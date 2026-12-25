import jwt from "jsonwebtoken";
import type { Request, Response, NextFunction } from "express";
import { config } from "./config.js";
import { AppError } from "./errors.js";

export type UserRole = "customer" | "restaurant" | "rider" | "admin";

export interface AuthUser {
  sub: string;
  role: UserRole;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
    }
  }
}

export function signToken(userId: string, role: UserRole): string {
  return jwt.sign({ sub: userId, role }, config.jwtSecret, { expiresIn: "24h" });
}

export function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) {
    return next(new AppError(401, "UNAUTHORIZED", "Missing or invalid Authorization header."));
  }
  const token = header.slice(7).trim();
  try {
    const payload = jwt.verify(token, config.jwtSecret) as AuthUser;
    req.user = payload;
    next();
  } catch {
    next(new AppError(401, "INVALID_TOKEN", "JWT token is invalid or expired."));
  }
}

export function requireRole(...roles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new AppError(401, "UNAUTHORIZED", "Authentication required."));
    }
    if (!roles.includes(req.user.role) && req.user.role !== "admin") {
      return next(new AppError(403, "FORBIDDEN", `Requires role: ${roles.join(", ")}`));
    }
    next();
  };
}
