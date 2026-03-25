import { Request, Response, NextFunction } from 'express';
import { getRedis } from '../config/redis';

/**
 * Middleware to track request count per tenant for metrics
 * Increments a daily counter keyed by tenant and day
 */
export async function requestTrackingMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (!req.tenant) {
    return next();
  }

  try {
    const redis = getRedis();
    const tenantId = req.tenant.id;
    
    // Get current month start date
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime();
    
    // Track total requests for billing period
    const key = `metrics:requests:${tenantId}:${monthStart}`;
    await redis.incr(key);
    
    // Set expiry to end of month + 1 day to preserve monthly stats
    const monthEnd = new Date(now.getFullYear(), now.getMonth() + 1, 1);
    const ttlSeconds = Math.ceil((monthEnd.getTime() - now.getTime()) / 1000) + 86400;
    await redis.expire(key, ttlSeconds);
  } catch (error) {
    // Non-blocking: don't let tracking failures affect the request
    // Log but continue
  }

  next();
}
