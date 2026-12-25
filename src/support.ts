import { pool } from "./db.js";
import { getRiderLocation } from "./redis.js";
import { estimateEtaMinutes } from "./tracking.js";

export type DelayReason =
  | "NONE"
  | "PAYMENT_PENDING"
  | "WAITING_FOR_RESTAURANT"
  | "WAITING_FOR_RIDER"
  | "RIDER_EN_ROUTE_PICKUP"
  | "RIDER_EN_ROUTE_DROP";

// Grounded tool call: always fetches live order state from PostgreSQL + Redis
async function toolGetOrderSnapshot(orderId: string) {
  const res = await pool.query(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (res.rowCount === 0) return null;
  const order = res.rows[0];
  const riderLoc = order.rider_id ? await getRiderLocation(order.rider_id) : null;
  const etaMinutes = estimateEtaMinutes(
    order.status,
    riderLoc?.lat ?? null,
    riderLoc?.lng ?? null,
    order.pickup_lat,
    order.pickup_lng,
    order.drop_lat,
    order.drop_lng
  );
  return { order, riderLoc, etaMinutes };
}

export function classifyDelayReason(order: any): DelayReason {
  const ageMin = (Date.now() - new Date(order.placed_at).getTime()) / 60_000;
  if (order.status === "DELIVERED" || order.status === "CANCELLED") return "NONE";
  if (order.payment_status !== "SUCCEEDED" && order.status === "PLACED") return "PAYMENT_PENDING";
  if (order.status === "ACCEPTED" && ageMin > 10) return "WAITING_FOR_RESTAURANT";
  if (order.status === "READY" && !order.rider_id) return "WAITING_FOR_RIDER";
  if (order.status === "READY" && order.rider_id) return "RIDER_EN_ROUTE_PICKUP";
  if (order.status === "PICKED_UP" && ageMin > 20) return "RIDER_EN_ROUTE_DROP";
  return "NONE";
}

export async function answerSupportQuery(orderId: string, question: string) {
  const snapshot = await toolGetOrderSnapshot(orderId);
  if (!snapshot) {
    return {
      order_id: orderId,
      found: false,
      status: null,
      delay_reason: "NONE" as DelayReason,
      answer: `I could not find an order with ID ${orderId}.`,
      tool_calls: [{ tool: "get_order_snapshot", order_id: orderId, found: false }],
    };
  }

  const { order, riderLoc, etaMinutes } = snapshot;
  const delayReason = classifyDelayReason(order);

  let answer = `Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}).`;
  if (order.rider_id) {
    answer += ` Rider ${order.rider_id} is assigned`;
    if (riderLoc) {
      answer += ` at (${riderLoc.lat.toFixed(4)}, ${riderLoc.lng.toFixed(4)})`;
    }
    answer += ".";
  } else if (order.status === "READY") {
    answer += " We are currently assigning the nearest available rider.";
  }

  if (etaMinutes !== null && order.status !== "DELIVERED" && order.status !== "CANCELLED") {
    answer += ` Estimated arrival is ~${etaMinutes} minute(s).`;
  }

  if (/late|delay|why|slow/i.test(question)) {
    const reasonText: Record<DelayReason, string> = {
      NONE: "No active delay is detected for this order.",
      PAYMENT_PENDING: "The order is waiting for payment confirmation before the restaurant can accept it.",
      WAITING_FOR_RESTAURANT: "The restaurant is still preparing the food.",
      WAITING_FOR_RIDER: "Food is ready and waiting for a nearby available rider to accept the offer.",
      RIDER_EN_ROUTE_PICKUP: "A rider has accepted the order and is heading to the restaurant for pickup.",
      RIDER_EN_ROUTE_DROP: "The rider has picked up the order and is on the way to the drop-off location.",
    };
    answer += ` Delay classification: ${delayReason}. ${reasonText[delayReason]}`;
  }

  return {
    order_id: order.id,
    found: true,
    status: order.status,
    payment_status: order.payment_status,
    rider_id: order.rider_id,
    eta_minutes: etaMinutes,
    delay_reason: delayReason,
    answer,
    tool_calls: [{ tool: "get_order_snapshot", order_id: orderId, found: true }],
  };
}
