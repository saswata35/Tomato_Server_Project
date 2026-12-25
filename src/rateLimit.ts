import type { Request, Response, NextFunction } from "express";
import { redis } from "./redis.js";

export function rateLimit(opts: { windowSec: number; max: number; prefix: string }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const ip = req.ip || req.socket.remoteAddress || "unknown";
      const key = `rl:${opts.prefix}:${ip}`;
      const count = await redis.incr(key);

      if (count === 1) {
        await redis.expire(key, opts.windowSec);
      }

      res.setHeader("X-RateLimit-Limit", String(opts.max));
      res.setHeader("X-RateLimit-Remaining", String(Math.max(0, opts.max - count)));

      if (count > opts.max) {
        res.status(429).json({
          error: {
            code: "RATE_LIMITED",
            message: `Too many requests. Limit is ${opts.max} per ${opts.windowSec}s.`,
          },
        });
        return;
      }

      next();
    } catch {
      // Fail open if Redis is briefly unavailable
      next();
    }
  };
}
