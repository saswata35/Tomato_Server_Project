import { Redis, type RedisOptions } from "ioredis";
import { config } from "./config.js";

const redisOptions: RedisOptions = {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
  keepAlive: 10000,
  ...(config.redisUrl.startsWith("rediss://") ? { tls: {} } : {}),
};

export const redis = new Redis(config.redisUrl, redisOptions);
export const pubRedis = new Redis(config.redisUrl, redisOptions);
export const subRedis = new Redis(config.redisUrl, redisOptions);

for (const [name, client] of [
  ["redis", redis],
  ["pubRedis", pubRedis],
  ["subRedis", subRedis],
] as const) {
  client.on("error", (err) => {
    console.error(`[${name}] Redis error:`, err.message);
  });
}

export const GEO_KEY = "riders:geo";
export const DISPATCH_QUEUE_KEY = "queue:dispatch";

export const riderHeartbeatKey = (riderId: string) => `rider:hb:${riderId}`;
export const riderLocKey = (riderId: string) => `rider:loc:${riderId}`;
export const orderChannel = (orderId: string) => `order:track:${orderId}`;

export async function setRiderLocation(riderId: string, lat: number, lng: number) {
  const nowIso = new Date().toISOString();
  const pipe = redis.pipeline();
  pipe.geoadd(GEO_KEY, lng, lat, riderId);
  pipe.set(riderHeartbeatKey(riderId), nowIso, "EX", config.riderOfflineSec);
  pipe.hset(riderLocKey(riderId), { lat: String(lat), lng: String(lng), updated_at: nowIso });
  pipe.expire(riderLocKey(riderId), config.riderOfflineSec * 2);
  await pipe.exec();
}

export async function getRiderLocation(riderId: string): Promise<{ lat: number; lng: number; updated_at: string } | null> {
  const data = await redis.hgetall(riderLocKey(riderId));
  if (!data || !data.lat || !data.lng) return null;
  return { lat: Number(data.lat), lng: Number(data.lng), updated_at: data.updated_at };
}

export async function getNearbyOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number
): Promise<Array<{ riderId: string; distanceKm: number }>> {
  const raw = (await redis.geosearch(
    GEO_KEY,
    "FROMLONLAT",
    lng,
    lat,
    "BYRADIUS",
    radiusKm,
    "km",
    "ASC",
    "WITHDIST",
    "COUNT",
    50
  )) as Array<[string, string]>;

  if (!raw || raw.length === 0) return [];

  // Filter out riders whose 60s heartbeat expired (silent -> offline)
  const pipe = redis.pipeline();
  for (const [id] of raw) {
    pipe.exists(riderHeartbeatKey(id));
  }
  const heartbeats = await pipe.exec();

  const online: Array<{ riderId: string; distanceKm: number }> = [];
  raw.forEach(([id, dist], i) => {
    const alive = heartbeats?.[i]?.[1] === 1;
    if (alive) {
      online.push({ riderId: id, distanceKm: Number(dist) });
    }
  });
  return online;
}
