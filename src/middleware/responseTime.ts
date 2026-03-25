import { Request, Response, NextFunction } from 'express';
import { getRedis } from '../config/redis';

const RESPONSE_TIME_KEY = 'metrics:response_times';
const WINDOW_SECONDS = 60;

export function responseTimeMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const start = Date.now();

  res.on('finish', () => {
    const duration = Date.now() - start;
    const redis = getRedis();
    const now = Date.now();

    // Store as "timestamp:duration" in a sorted set, score = timestamp
    redis
      .zadd(RESPONSE_TIME_KEY, now, `${now}:${duration}`)
      .then(() => {
        // Remove entries older than 60 seconds
        return redis.zremrangebyscore(RESPONSE_TIME_KEY, 0, now - WINDOW_SECONDS * 1000);
      })
      .then(() => redis.expire(RESPONSE_TIME_KEY, WINDOW_SECONDS * 2))
      .catch(() => {
        // Non-critical — don't crash on metrics failure
      });
  });

  next();
}

export async function getAverageResponseTime(): Promise<number> {
  const redis = getRedis();
  const now = Date.now();
  const windowStart = now - WINDOW_SECONDS * 1000;

  const entries = await redis.zrangebyscore(RESPONSE_TIME_KEY, windowStart, now);

  if (entries.length === 0) return 0;

  const durations = entries.map((entry) => {
    const parts = entry.split(':');
    return parseInt(parts[1] ?? '0', 10);
  });

  const sum = durations.reduce((a, b) => a + b, 0);
  return Math.round(sum / durations.length);
}
