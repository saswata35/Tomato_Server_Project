import { config } from "./config.js";
import { pool, withTx } from "./db.js";
import { dequeueDispatch, enqueueDispatch } from "./queue.js";
import { redis, getNearbyOnlineRiders, getRiderLocation } from "./redis.js";
import { AppError } from "./errors.js";
import { publishTrackingEvent, estimateEtaMinutes } from "./tracking.js";

let running = false;

const DISPATCH_QUEUE_KEY = "queue:dispatch"; // Match the key name in src/queue.ts if different
const BATCH_PICKUP_MAX_KM = 1.5;
const BATCH_DROP_MAX_KM = 2.5;

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const R = 6371;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

async function getSurgeDispatchRadiusKm(): Promise<{
  radiusKm: number;
  queueLen: number;
  surgeMultiplier: number;
}> {
  let queueLen = 0;
  try {
    queueLen = await redis.llen(DISPATCH_QUEUE_KEY);
  } catch {
    queueLen = 0;
  }

  let surgeMultiplier = 1.0;
  if (queueLen >= 50) surgeMultiplier = 2.0;
  else if (queueLen >= 20) surgeMultiplier = 1.5;
  else if (queueLen >= 10) surgeMultiplier = 1.25;

  const radiusKm = Number((config.dispatchRadiusKm * surgeMultiplier).toFixed(2));
  if (surgeMultiplier > 1.0) {
    console.log(
      `[SURGE] queueLen=${queueLen} multiplier=${surgeMultiplier}x expandedRadiusKm=${radiusKm}`
    );
  }

  return { radiusKm, queueLen, surgeMultiplier };
}

async function canBatchWithRider(
  client: { query: typeof pool.query },
  riderId: string,
  order: { pickup_lat: number; pickup_lng: number; drop_lat: number; drop_lng: number }
): Promise<boolean> {
  const existing = await client.query(
    `SELECT id, pickup_lat, pickup_lng, drop_lat, drop_lng
     FROM orders
     WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')
     LIMIT 1`,
    [riderId]
  );

  if ((existing.rowCount ?? 0) === 0) return true;

  const active = existing.rows[0];
  const pickupDist = haversineKm(
    active.pickup_lat,
    active.pickup_lng,
    order.pickup_lat,
    order.pickup_lng
  );
  const dropDist = haversineKm(
    active.drop_lat,
    active.drop_lng,
    order.drop_lat,
    order.drop_lng
  );

  const ok = pickupDist <= BATCH_PICKUP_MAX_KM && dropDist <= BATCH_DROP_MAX_KM;
  if (ok) {
    console.log(
      `[BATCH] rider=${riderId} matched activeOrder=${active.id} pickupDist=${pickupDist.toFixed(2)}km dropDist=${dropDist.toFixed(2)}km`
    );
  }
  return ok;
}

export async function startDispatchWorker() {
  if (running) return;
  running = true;

  // Background loop: expire stale PENDING offers (>30s) and re-enqueue orders
  const expiryTimer = setInterval(async () => {
    try {
      const expired = await pool.query(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = now()
         WHERE status = 'PENDING' AND expires_at <= now()
         RETURNING order_id`
      );
      for (const row of expired.rows) {
        await enqueueDispatch(row.order_id, "OFFER_EXPIRED");
      }
    } catch (err) {
      console.error("[DISPATCH_EXPIRY_ERR]", err);
    }
  }, config.dispatchPollMs);

  expiryTimer.unref?.();

  // Main queue consumer loop
  (async () => {
    while (running) {
      try {
        const job = await dequeueDispatch(1);
        if (!job) continue;
        await assignNextOffer(job.orderId);
      } catch (err) {
        console.error("[DISPATCH_WORKER_ERR]", err);
      }
    }
  })();
}

export async function assignNextOffer(orderId: string) {
  const orderRes = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (orderRes.rowCount === 0) return;
  const order = orderRes.rows[0];

  // Only dispatch READY orders with no assigned rider
  if (order.status !== "READY" || order.rider_id !== null) return;

  // Skip if there is already an active non-expired PENDING offer
  const activeOffer = await pool.query(
    `SELECT id FROM dispatch_offers
     WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()
     LIMIT 1`,
    [orderId]
  );
  if ((activeOffer.rowCount ?? 0) > 0) return;

  // Exclude riders who already received an offer for this order
  const triedRes = await pool.query(
    `SELECT rider_id FROM dispatch_offers WHERE order_id = $1`,
    [orderId]
  );
  const triedSet = new Set<string>(triedRes.rows.map((r) => r.rider_id));

  // Surge-aware dynamic search radius
  const { radiusKm } = await getSurgeDispatchRadiusKm();

  const candidates = await getNearbyOnlineRiders(
    order.pickup_lat,
    order.pickup_lng,
    radiusKm
  );

  if (candidates.length === 0) {
    console.log(
      `[DISPATCH] No online riders within ${radiusKm}km for order ${orderId}`
    );
    return;
  }

  for (const cand of candidates) {
    if (triedSet.has(cand.riderId)) continue;

    // Verify capacity and batch compatibility atomically before creating the offer
    const created = await withTx(async (client) => {
      const oLock = await client.query(
        `SELECT status, rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng
         FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId]
      );
      if (oLock.rowCount === 0) return false;
      const lockedOrder = oLock.rows[0];
      if (lockedOrder.status !== "READY" || lockedOrder.rider_id !== null) return false;

      const rLock = await client.query(
        `SELECT id, active_load, capacity FROM actors WHERE id = $1 AND role = 'rider' FOR UPDATE`,
        [cand.riderId]
      );
      if (rLock.rowCount === 0) return false;
      const rider = rLock.rows[0];
      if (rider.active_load >= rider.capacity) return false;

      // Batching rule: if rider already carries an order, only allow another nearby order
      if (rider.active_load > 0) {
        const batchable = await canBatchWithRider(client, cand.riderId, lockedOrder);
        if (!batchable) return false;
      }

      const pending = await client.query(
        `SELECT 1 FROM dispatch_offers
         WHERE order_id = $1 AND status = 'PENDING' AND expires_at > now()
         LIMIT 1`,
        [orderId]
      );
      if ((pending.rowCount ?? 0) > 0) return false;

      const ins = await client.query(
        `INSERT INTO dispatch_offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', now() + ($3 || ' seconds')::interval)
         ON CONFLICT (order_id, rider_id) DO NOTHING
         RETURNING id`,
        [orderId, cand.riderId, config.offerTimeoutSec]
      );
      return (ins.rowCount ?? 0) > 0;
    });

    if (created) {
      console.log(`[DISPATCH] Created offer for order ${orderId} -> rider ${cand.riderId}`);
      return;
    }
  }

  console.log(
    `[DISPATCH] No eligible rider found for order ${orderId} (${candidates.length} nearby within ${radiusKm}km, ${triedSet.size} already tried)`
  );
}

export async function acceptOffer(riderId: string, offerId: string) {
  const result = await withTx(async (client) => {
    const offerRes = await client.query(
      `SELECT * FROM dispatch_offers WHERE id = $1 AND rider_id = $2 FOR UPDATE`,
      [offerId, riderId]
    );
    if (offerRes.rowCount === 0) {
      throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found for this rider.");
    }
    const offer = offerRes.rows[0];

    if (offer.status === "EXPIRED" || new Date(offer.expires_at).getTime() <= Date.now()) {
      await client.query(
        `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = now() WHERE id = $1`,
        [offerId]
      );
      throw new AppError(409, "OFFER_EXPIRED", "Offer has expired.");
    }
    if (offer.status !== "PENDING") {
      throw new AppError(409, "OFFER_NOT_PENDING", `Offer is already ${offer.status}.`);
    }

    // Lock order and rider in deterministic order to avoid deadlocks
    const orderRes = await client.query(
      `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
      [offer.order_id]
    );
    if (orderRes.rowCount === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found.");
    }
    const order = orderRes.rows[0];
    if (order.rider_id !== null || order.status !== "READY") {
      await client.query(
        `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = now() WHERE id = $1`,
        [offerId]
      );
      throw new AppError(409, "ORDER_ALREADY_ASSIGNED", "Order is already assigned or no longer READY.");
    }

    const riderRes = await client.query(
      `SELECT id, active_load, capacity FROM actors WHERE id = $1 AND role = 'rider' FOR UPDATE`,
      [riderId]
    );
    if (riderRes.rowCount === 0) {
      throw new AppError(404, "RIDER_NOT_FOUND", "Rider not found.");
    }
    const rider = riderRes.rows[0];
    if (rider.active_load >= rider.capacity) {
      throw new AppError(409, "RIDER_AT_CAPACITY", "Rider has reached maximum carrying capacity.");
    }

    // Accept offer, assign order, increment rider load atomically
    await client.query(
      `UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = now() WHERE id = $1`,
      [offerId]
    );
    await client.query(
      `UPDATE dispatch_offers SET status = 'REJECTED', responded_at = now()
       WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
      [offer.order_id, offerId]
    );
    await client.query(
      `UPDATE actors SET active_load = active_load + 1 WHERE id = $1`,
      [riderId]
    );
    const updatedOrder = await client.query(
      `UPDATE orders SET rider_id = $1, updated_at = now() WHERE id = $2 RETURNING *`,
      [riderId, offer.order_id]
    );
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, note)
       VALUES ($1, $2, $3, $4, 'Rider accepted offer')`,
      [offer.order_id, order.status, order.status, riderId]
    );

    return updatedOrder.rows[0];
  });

  const loc = await getRiderLocation(riderId);
  await publishTrackingEvent({
    type: "offer_accepted",
    order_id: result.id,
    status: result.status,
    rider_id: riderId,
    location: loc ? { lat: loc.lat, lng: loc.lng } : null,
    eta_minutes: estimateEtaMinutes(
      result.status,
      loc?.lat ?? null,
      loc?.lng ?? null,
      result.pickup_lat,
      result.pickup_lng,
      result.drop_lat,
      result.drop_lng
    ),
    timestamp: new Date().toISOString(),
  });

  return result;
}
