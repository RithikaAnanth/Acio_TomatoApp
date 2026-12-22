import type { NextFunction, Request, Response } from "express";
import { incrementRateLimit } from "./redis";

interface Bucket { start: number; count: number }
const buckets = new Map<string, Bucket>();
const cleanupTimer = setInterval(() => {
  const cutoff = Date.now() - 60_000;
  for (const [key, bucket] of buckets) if (bucket.start < cutoff) buckets.delete(key);
}, 60_000);
cleanupTimer.unref();

export function rateLimit(name: string, limit: number, windowMs: number, keyFor: (req: Request) => string = req => req.ip ?? "unknown") {
  return (req: Request, res: Response, next: NextFunction): void => {
    const now = Date.now();
    const key = `${name}:${keyFor(req)}`;
    if (process.env.REDIS_URL) {
      void incrementRateLimit(`tomato:rate:${key}`, windowMs).then(count => {
        applyLimit(count, limit, windowMs, res, next);
      }, next);
      return;
    }
    let bucket = buckets.get(key);
    if (!bucket || now - bucket.start >= windowMs) {
      bucket = { start: now, count: 0 };
      buckets.set(key, bucket);
    }
    bucket.count++;
    applyLimit(bucket.count, limit, windowMs, res, next);
  };
}

function applyLimit(count: number, limit: number, windowMs: number, res: Response, next: NextFunction): void {
  res.setHeader("RateLimit-Limit", String(limit));
  res.setHeader("RateLimit-Remaining", String(Math.max(0, limit - count)));
  res.setHeader("RateLimit-Reset", String(Math.ceil((Date.now() + windowMs) / 1000)));
  if (count > limit) {
    res.status(429).json({ error: { code: "RATE_LIMITED", message: "Too many requests. Try again later." } });
    return;
  }
  next();
}
