export const config = {
  port: Number(process.env.PORT ?? 3000),
  databaseUrl: process.env.DATABASE_URL ?? "postgres://tomato:tomato@localhost:5432/tomato",
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  jwtSecret: process.env.JWT_SECRET ?? "dev_jwt_secret_change_me",
  webhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test",
  webhookToleranceSec: Number(process.env.WEBHOOK_TOLERANCE_SEC ?? 300),
  enableEvalHooks: (process.env.ENABLE_EVAL_HOOKS ?? "true").toLowerCase() === "true",
  riderOfflineSec: Number(process.env.RIDER_OFFLINE_SEC ?? 60),
  dispatchRadiusKm: Number(process.env.DISPATCH_RADIUS_KM ?? 5),
  offerTimeoutSec: Number(process.env.OFFER_TIMEOUT_SEC ?? 30),
  dispatchPollMs: Number(process.env.DISPATCH_POLL_MS ?? 1000),
};
