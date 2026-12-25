import { redis, DISPATCH_QUEUE_KEY } from "./redis.js";

export interface DispatchJob {
  orderId: string;
  reason: "ORDER_READY" | "OFFER_EXPIRED" | "RETRY";
  enqueuedAt: number;
}

export async function enqueueDispatch(orderId: string, reason: DispatchJob["reason"]) {
  const job: DispatchJob = { orderId, reason, enqueuedAt: Date.now() };
  await redis.rpush(DISPATCH_QUEUE_KEY, JSON.stringify(job));
}

export async function dequeueDispatch(timeoutSec = 1): Promise<DispatchJob | null> {
  const res = await redis.blpop(DISPATCH_QUEUE_KEY, timeoutSec);
  if (!res) return null;
  try {
    return JSON.parse(res[1]) as DispatchJob;
  } catch {
    return null;
  }
}
