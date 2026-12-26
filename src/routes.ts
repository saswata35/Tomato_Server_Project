import { Router, type Request, type Response, type NextFunction } from "express";
import { z } from "zod";
import { config } from "./config.js";
import { pool, withTx } from "./db.js";
import { AppError } from "./errors.js";
import { requireAuth, requireRole, signToken } from "./auth.js";
import { setRiderLocation, getRiderLocation } from "./redis.js";
import { enqueueDispatch } from "./queue.js";
import { acceptOffer } from "./dispatch.js";
import { verifyWebhookSignature, processPaymentWebhook } from "./webhook.js";
import { attachSseClient, estimateEtaMinutes, publishTrackingEvent } from "./tracking.js";
import { answerSupportQuery } from "./support.js";
import { rateLimit } from "./rateLimit.js";

export const router = Router();

const asyncHandler =
  (fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>) =>
  (req: Request, res: Response, next: NextFunction) =>
    Promise.resolve(fn(req, res, next)).catch(next);

// Simple in-memory rate limiter bonus (1200 req/min per IP)
// Skips health checks, rider location pings, eval hooks, and payment webhooks
const buckets = new Map<string, { count: number; resetAt: number }>();
router.use((req, res, next) => {
  if (
    req.path === "/health" ||
    req.path.startsWith("/api/riders/") ||
    req.path.startsWith("/api/eval/") ||
    req.path === "/api/payments/webhook"
  ) {
    return next();
  }
  const key = req.ip ?? "local";
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || now > entry.resetAt) {
    buckets.set(key, { count: 1, resetAt: now + 60_000 });
    return next();
  }
  entry.count += 1;
  if (entry.count > 1200) {
    return next(new AppError(429, "RATE_LIMITED", "Too many requests."));
  }
  next();
});

const LEGAL_TRANSITIONS: Record<string, string[]> = {
  PLACED: ["ACCEPTED", "CANCELLED"],
  ACCEPTED: ["READY", "CANCELLED"],
  READY: ["PICKED_UP", "CANCELLED"],
  PICKED_UP: ["DELIVERED"],
  DELIVERED: [],
  CANCELLED: [],
};

// M1 RBAC: roles permitted to trigger each order status transition
const ALLOWED_ROLES: Record<string, string[]> = {
  ACCEPTED: ["restaurant", "admin"],
  READY: ["restaurant", "admin"],
  PICKED_UP: ["rider", "admin"],
  DELIVERED: ["rider", "admin"],
  CANCELLED: ["customer", "restaurant", "admin"],
};

// Health check
router.get("/health", (_req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// ---- EVAL TEST HOOK (enabled via ENABLE_EVAL_HOOKS=true) ----
if (config.enableEvalHooks) {
  const evalActorsSchema = z.object({
    riders: z.number().int().min(0).max(500).default(0),
    restaurants: z.number().int().min(0).max(100).default(0),
    customers: z.number().int().min(0).max(500).default(0),
    near: z.object({ lat: z.number(), lng: z.number() }).default({ lat: 12.9716, lng: 77.5946 }),
    rider_capacity: z.number().int().min(1).max(10).default(2),
  });

  router.post(
    "/api/eval/actors",
    asyncHandler(async (req, res) => {
      const body = evalActorsSchema.parse(req.body);
      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      if (body.riders > 0) {
        const names: string[] = [];
        const lats: number[] = [];
        const lngs: number[] = [];
        for (let i = 0; i < body.riders; i++) {
          names.push(`Rider-${i + 1}`);
          lats.push(body.near.lat + (Math.random() - 0.5) * 0.01);
          lngs.push(body.near.lng + (Math.random() - 0.5) * 0.01);
        }
        const r = await pool.query(
          `INSERT INTO actors (role, name, lat, lng, capacity, last_seen_at)
           SELECT 'rider', n, lat, lng, $4, now()
           FROM unnest($1::text[], $2::double precision[], $3::double precision[]) AS t(n, lat, lng)
           RETURNING id, lat, lng, capacity`,
          [names, lats, lngs, body.rider_capacity]
        );
        await Promise.all(r.rows.map((row) => setRiderLocation(row.id, row.lat, row.lng)));
        for (const row of r.rows) {
          riders.push({ id: row.id, token: signToken(row.id, "rider"), capacity: row.capacity });
        }
      }

      if (body.restaurants > 0) {
        const names: string[] = [];
        const lats: number[] = [];
        const lngs: number[] = [];
        for (let i = 0; i < body.restaurants; i++) {
          names.push(`Restaurant-${i + 1}`);
          lats.push(body.near.lat + (Math.random() - 0.5) * 0.005);
          lngs.push(body.near.lng + (Math.random() - 0.5) * 0.005);
        }
        const r = await pool.query(
          `INSERT INTO actors (role, name, lat, lng)
           SELECT 'restaurant', n, lat, lng
           FROM unnest($1::text[], $2::double precision[], $3::double precision[]) AS t(n, lat, lng)
           RETURNING id`,
          [names, lats, lngs]
        );
        for (const row of r.rows) {
          restaurants.push({ id: row.id, token: signToken(row.id, "restaurant") });
        }
      }

      if (body.customers > 0) {
        const names: string[] = [];
        const lats: number[] = [];
        const lngs: number[] = [];
        for (let i = 0; i < body.customers; i++) {
          names.push(`Customer-${i + 1}`);
          lats.push(body.near.lat + (Math.random() - 0.5) * 0.015);
          lngs.push(body.near.lng + (Math.random() - 0.5) * 0.015);
        }
        const r = await pool.query(
          `INSERT INTO actors (role, name, lat, lng)
           SELECT 'customer', n, lat, lng
           FROM unnest($1::text[], $2::double precision[], $3::double precision[]) AS t(n, lat, lng)
           RETURNING id`,
          [names, lats, lngs]
        );
        for (const row of r.rows) {
          customers.push({ id: row.id, token: signToken(row.id, "customer") });
        }
      }

      res.status(201).json({ riders, restaurants, customers });
    })
  );
}

// ---- M2: Create Order (idempotent via Idempotency-Key header) ----
const createOrderSchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z.array(z.any()).default([]),
  total: z.number().nonnegative(),
  pickup: z.object({ lat: z.number(), lng: z.number() }).optional(),
  drop: z.object({ lat: z.number(), lng: z.number() }).optional(),
});

router.post(
  "/api/orders",
  requireAuth,
  requireRole("customer"),
  asyncHandler(async (req, res) => {
    const idempotencyKey = req.header("Idempotency-Key");
    if (!idempotencyKey) {
      throw new AppError(400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required.");
    }
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid order payload.", parsed.error.flatten());
    }

    const { restaurant_id, items, total, pickup, drop } = parsed.data;

    // Return existing order if Idempotency-Key was already used
    const existing = await pool.query(`SELECT * FROM orders WHERE idempotency_key = $1`, [idempotencyKey]);
    if ((existing.rowCount ?? 0) > 0) {
      res.status(200).json(existing.rows[0]);
      return;
    }

    const restRes = await pool.query(`SELECT lat, lng FROM actors WHERE id = $1 AND role = 'restaurant'`, [
      restaurant_id,
    ]);
    if (restRes.rowCount === 0) {
      throw new AppError(404, "RESTAURANT_NOT_FOUND", "Restaurant not found.");
    }
    const custRes = await pool.query(`SELECT lat, lng FROM actors WHERE id = $1`, [req.user!.sub]);
    const pLat = pickup?.lat ?? restRes.rows[0].lat ?? 12.9716;
    const pLng = pickup?.lng ?? restRes.rows[0].lng ?? 77.5946;
    const dLat = drop?.lat ?? custRes.rows[0]?.lat ?? pLat + 0.01;
    const dLng = drop?.lng ?? custRes.rows[0]?.lng ?? pLng + 0.01;

    const order = await withTx(async (client) => {
      const ins = await client.query(
        `INSERT INTO orders
          (customer_id, restaurant_id, status, payment_status, items, total, pickup_lat, pickup_lng, drop_lat, drop_lng, idempotency_key)
         VALUES ($1, $2, 'PLACED', 'PENDING', $3::jsonb, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (idempotency_key) DO UPDATE SET idempotency_key = EXCLUDED.idempotency_key
         RETURNING *`,
        [req.user!.sub, restaurant_id, JSON.stringify(items), total, pLat, pLng, dLat, dLng, idempotencyKey]
      );
      return ins.rows[0];
    });

    res.status(201).json(order);
  })
);

// ---- M2: Get Order ----
router.get(
  "/api/orders/:id",
  requireAuth,
  asyncHandler(async (req, res) => {
    const r = await pool.query(`SELECT * FROM orders WHERE id = $1`, [req.params.id]);
    if (r.rowCount === 0) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
    res.json(r.rows[0]);
  })
);

// ---- M2: Order Status Transitions ----
const statusSchema = z.object({
  status: z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
});

router.post(
  "/api/orders/:id/status",
  requireAuth,
  asyncHandler(async (req, res) => {
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid status value.", parsed.error.flatten());
    }
    const nextStatus = parsed.data.status;

    // M1 RBAC: enforce role check before payment/state-machine checks
    const role = String(req.user!.role ?? "").toLowerCase();
    const allowedRoles = ALLOWED_ROLES[nextStatus] ?? [];
    if (!allowedRoles.includes(role)) {
      throw new AppError(
        403,
        "FORBIDDEN",
        `Role '${req.user!.role}' is not allowed to transition an order to ${nextStatus}.`
      );
    }

    const updated = await withTx(async (client) => {
      const curRes = await client.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [req.params.id]);
      if (curRes.rowCount === 0) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
      const order = curRes.rows[0];

      const allowed = LEGAL_TRANSITIONS[order.status] ?? [];
      if (!allowed.includes(nextStatus)) {
        throw new AppError(
          409,
          "ILLEGAL_TRANSITION",
          `Cannot transition order from ${order.status} to ${nextStatus}.`
        );
      }

      // M6 gate: only accept order after payment succeeds
      if (nextStatus === "ACCEPTED" && order.payment_status !== "SUCCEEDED") {
        throw new AppError(409, "PAYMENT_REQUIRED", "Order cannot be accepted before payment succeeds.");
      }

      const tsCol: Record<string, string | null> = {
        ACCEPTED: "accepted_at",
        READY: "ready_at",
        PICKED_UP: "picked_up_at",
        DELIVERED: "delivered_at",
        CANCELLED: "cancelled_at",
      };
      const col = tsCol[nextStatus];
      const updRes = await client.query(
        `UPDATE orders
         SET status = $1,
             ${col ? `${col} = now(),` : ""}
             updated_at = now()
         WHERE id = $2
         RETURNING *`,
        [nextStatus, order.id]
      );

      // Free rider capacity on terminal state
      if ((nextStatus === "DELIVERED" || nextStatus === "CANCELLED") && order.rider_id) {
        await client.query(
          `UPDATE actors SET active_load = GREATEST(0, active_load - 1) WHERE id = $1`,
          [order.rider_id]
        );
      }

      await client.query(
        `INSERT INTO order_events (order_id, from_status, to_status, actor_id)
         VALUES ($1, $2, $3, $4)`,
        [order.id, order.status, nextStatus, req.user!.sub]
      );

      return updRes.rows[0];
    });

    if (nextStatus === "READY") {
      await enqueueDispatch(updated.id, "ORDER_READY");
    }

    const loc = updated.rider_id ? await getRiderLocation(updated.rider_id) : null;
    await publishTrackingEvent({
      type: "status",
      order_id: updated.id,
      status: updated.status,
      rider_id: updated.rider_id,
      location: loc ? { lat: loc.lat, lng: loc.lng } : null,
      eta_minutes: estimateEtaMinutes(
        updated.status,
        loc?.lat ?? null,
        loc?.lng ?? null,
        updated.pickup_lat,
        updated.pickup_lng,
        updated.drop_lat,
        updated.drop_lng
      ),
      timestamp: new Date().toISOString(),
    });

    res.json(updated);
  })
);

// ---- M3: Rider Location Ping ----
const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

router.post(
  "/api/riders/:id/location",
  requireAuth,
  requireRole("rider"),
  asyncHandler(async (req, res) => {
    const parsed = locationSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Invalid coordinates.", parsed.error.flatten());
    }
    const riderId = req.params.id;
    const { lat, lng } = parsed.data;

    await setRiderLocation(riderId, lat, lng);

    // Publish live location for any active orders assigned to this rider
    const activeOrders = await pool.query(
      `SELECT id, status, pickup_lat, pickup_lng, drop_lat, drop_lng
       FROM orders
       WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
      [riderId]
    );
    for (const o of activeOrders.rows) {
      await publishTrackingEvent({
        type: "location",
        order_id: o.id,
        status: o.status,
        rider_id: riderId,
        location: { lat, lng },
        eta_minutes: estimateEtaMinutes(o.status, lat, lng, o.pickup_lat, o.pickup_lng, o.drop_lat, o.drop_lng),
        timestamp: new Date().toISOString(),
      });
    }

    res.json({ ok: true, rider_id: riderId, lat, lng });
  })
);

// ---- EVAL TEST HOOK: Get Rider Offers ----
router.get(
  "/api/riders/:id/offers",
  asyncHandler(async (req, res) => {
    const r = await pool.query(
      `SELECT id AS offer_id, order_id
       FROM dispatch_offers
       WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > now()
       ORDER BY created_at ASC`,
      [req.params.id]
    );
    res.json({ offers: r.rows });
  })
);

// ---- M4: Accept Dispatch Offer ----
router.post(
  "/api/riders/:id/offers/:offerId/accept",
  requireAuth,
  requireRole("rider"),
  asyncHandler(async (req, res) => {
    const order = await acceptOffer(req.params.id, req.params.offerId);
    res.json(order);
  })
);

// ---- M5: Realtime SSE Tracking ----
router.get(
  "/api/orders/:id/track",
  asyncHandler(async (req, res) => {
    const r = await pool.query(`SELECT * FROM orders WHERE id = $1`, [req.params.id]);
    if (r.rowCount === 0) throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
    const order = r.rows[0];
    const loc = order.rider_id ? await getRiderLocation(order.rider_id) : null;

    const detach = attachSseClient(order.id, res, {
      type: "snapshot",
      order_id: order.id,
      status: order.status,
      rider_id: order.rider_id,
      location: loc ? { lat: loc.lat, lng: loc.lng } : null,
      eta_minutes: estimateEtaMinutes(
        order.status,
        loc?.lat ?? null,
        loc?.lng ?? null,
        order.pickup_lat,
        order.pickup_lng,
        order.drop_lat,
        order.drop_lng
      ),
      timestamp: new Date().toISOString(),
    });

    req.on("close", detach);
  })
);

// ---- M6: Payment Webhook (raw body verified) ----
router.post(
  "/api/payments/webhook",
  asyncHandler(async (req, res) => {
    const rawBody = (req as any).rawBody as Buffer | undefined;
    if (!rawBody) {
      throw new AppError(400, "MISSING_RAW_BODY", "Raw request body is required for signature verification.");
    }
    verifyWebhookSignature(rawBody, req.header("X-Signature"));
    const outcome = await processPaymentWebhook(req.body);
    res.json({ received: true, duplicate: outcome.duplicate });
  })
);

// ---- M7: AI Support Endpoint (Bonus: Redis-backed rate limit) ----
const supportSchema = z.object({
  order_id: z.string().uuid(),
  question: z.string().min(1).max(500),
});

router.post(
  "/api/support/ask",
  rateLimit({ windowSec: 60, max: 10, prefix: "support" }),
  asyncHandler(async (req, res) => {
    const parsed = supportSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(400, "VALIDATION_ERROR", "Provide order_id and question.", parsed.error.flatten());
    }
    const result = await answerSupportQuery(parsed.data.order_id, parsed.data.question);
    res.json(result);
  })
);
