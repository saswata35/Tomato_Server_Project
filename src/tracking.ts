import type { Response } from "express";
import { pubRedis, subRedis, orderChannel } from "./redis.js";

export interface TrackingEvent {
  type: "status" | "location" | "offer_accepted" | "snapshot";
  order_id: string;
  status?: string;
  rider_id?: string | null;
  location?: { lat: number; lng: number } | null;
  eta_minutes?: number | null;
  timestamp: string;
}

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function estimateEtaMinutes(
  status: string,
  riderLat: number | null,
  riderLng: number | null,
  pickupLat: number,
  pickupLng: number,
  dropLat: number,
  dropLng: number
): number | null {
  if (status === "DELIVERED" || status === "CANCELLED") return 0;
  const avgSpeedKmh = 24; // ~0.4 km/min urban delivery average
  const kmToMin = (km: number) => Math.max(1, Math.round((km / avgSpeedKmh) * 60));

  if (riderLat !== null && riderLng !== null) {
    if (status === "PICKED_UP") {
      return kmToMin(haversineKm(riderLat, riderLng, dropLat, dropLng));
    }
    const toPickup = kmToMin(haversineKm(riderLat, riderLng, pickupLat, pickupLng));
    const toDrop = kmToMin(haversineKm(pickupLat, pickupLng, dropLat, dropLng));
    return toPickup + toDrop + 2;
  }

  return kmToMin(haversineKm(pickupLat, pickupLng, dropLat, dropLng)) + 8;
}

export async function publishTrackingEvent(event: TrackingEvent) {
  await pubRedis.publish(orderChannel(event.order_id), JSON.stringify(event));
}

const clientsByOrder = new Map<string, Set<Response>>();
let subscriberReady = false;

export async function initTrackingSubscriber() {
  if (subscriberReady) return;
  subscriberReady = true;

  subRedis.on("pmessage", (_pattern, channel, message) => {
    const orderId = channel.replace("order:track:", "");
    const set = clientsByOrder.get(orderId);
    if (!set) return;
    for (const res of set) {
      res.write(`data: ${message}\n\n`);
    }
  });

  await subRedis.psubscribe("order:track:*");
}

export function attachSseClient(orderId: string, res: Response, initialEvent: TrackingEvent) {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  let set = clientsByOrder.get(orderId);
  if (!set) {
    set = new Set();
    clientsByOrder.set(orderId, set);
  }
  set.add(res);

  res.write(`data: ${JSON.stringify(initialEvent)}\n\n`);

  const keepAlive = setInterval(() => {
    res.write(": ping\n\n");
  }, 15_000);

  return () => {
    clearInterval(keepAlive);
    set?.delete(res);
    if (set && set.size === 0) clientsByOrder.delete(orderId);
  };
}
