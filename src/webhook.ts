import crypto from "node:crypto";
import { config } from "./config.js";
import { AppError } from "./errors.js";
import { withTx } from "./db.js";
import { publishTrackingEvent, estimateEtaMinutes } from "./tracking.js";

export function verifyWebhookSignature(rawBody: Buffer, sigHeader: string | undefined) {
  if (!sigHeader) {
    throw new AppError(401, "MISSING_SIGNATURE", "Missing X-Signature header.");
  }

  const parts = Object.fromEntries(
    sigHeader.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return idx > 0 ? [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()] : ["", ""];
    })
  );

  const t = parts["t"];
  const v1 = parts["v1"];
  if (!t || !v1) {
    throw new AppError(401, "INVALID_SIGNATURE_FORMAT", "X-Signature must contain t and v1.");
  }

  const ts = Number(t);
  if (!Number.isFinite(ts)) {
    throw new AppError(401, "INVALID_TIMESTAMP", "Invalid webhook timestamp.");
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSec - ts) > config.webhookToleranceSec) {
    throw new AppError(401, "WEBHOOK_EXPIRED", "Webhook timestamp outside allowed tolerance.");
  }

  const signedPayload = `${t}.${rawBody.toString("utf8")}`;
  const expected = crypto
    .createHmac("sha256", config.webhookSecret)
    .update(signedPayload)
    .digest("hex");

  const expectedBuf = Buffer.from(expected, "hex");
  const actualBuf = Buffer.from(v1, "hex");

  if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
    throw new AppError(401, "INVALID_SIGNATURE", "Webhook signature verification failed.");
  }
}

export async function processPaymentWebhook(event: {
  id: string;
  type: string;
  data: { order_id: string; amount: number };
}) {
  const result = await withTx(async (client) => {
    // Idempotency guard
    const insertEvent = await client.query(
      `INSERT INTO webhook_events (event_id, event_type, order_id, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (event_id) DO NOTHING
       RETURNING event_id`,
      [event.id, event.type, event.data.order_id, JSON.stringify(event)]
    );

    if (insertEvent.rowCount === 0) {
      return { duplicate: true, order: null };
    }

    const orderRes = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [event.data.order_id]
    );

    if (orderRes.rowCount === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order in webhook does not exist.");
    }

    const order = orderRes.rows[0];
    if (event.type === "payment.succeeded") {
      const updated = await client.query(
        `UPDATE orders
         SET payment_status = 'SUCCEEDED',
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [order.id]
      );
      return { duplicate: false, order: updated.rows[0] };
    }

    return { duplicate: false, order };
  });

  if (result.order && !result.duplicate) {
    await publishTrackingEvent({
      type: "status",
      order_id: result.order.id,
      status: result.order.status,
      rider_id: result.order.rider_id,
      eta_minutes: estimateEtaMinutes(
        result.order.status,
        null,
        null,
        result.order.pickup_lat,
        result.order.pickup_lng,
        result.order.drop_lat,
        result.order.drop_lng
      ),
      timestamp: new Date().toISOString(),
    });
  }

  return result;
}
