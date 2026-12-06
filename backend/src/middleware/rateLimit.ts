import type { Request, RequestHandler } from "express";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import { config } from "../config/index.js";
import { AppError } from "../types/api.js";

const MINUTE = 60_000;

function limiter(options: {
  windowMs: number;
  limit: number;
  message: string;
  /** Count per signed-in user instead of per IP. */
  perUser?: boolean;
}): RequestHandler {
  return rateLimit({
    windowMs: options.windowMs,
    limit: options.limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: (req: Request) =>
      options.perUser && req.user ? `user:${req.user.sub}` : ipKeyGenerator(req.ip ?? ""),
    handler: (_req, _res, next) => {
      next(new AppError(options.message, 429, "RATE_LIMITED"));
    },
  });
}

const { rateLimits } = config;

export const signupLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: rateLimits.signupsPerHour,
  message: "Too many new accounts from this network. Try again in an hour.",
});

export const loginLimiter = limiter({
  windowMs: 15 * MINUTE,
  limit: rateLimits.loginsPer15Min,
  message: "Too many login attempts. Try again in 15 minutes.",
});

export const backtestLimiter = limiter({
  windowMs: 60 * MINUTE,
  limit: rateLimits.backtestsPerHour,
  message: "Backtest limit reached. Try again later.",
  perUser: true,
});

export const validationLimiter = limiter({
  windowMs: 10 * MINUTE,
  limit: rateLimits.validationsPer10Min,
  message: "Too many validations. Try again in a few minutes.",
  perUser: true,
});
