import { Request, Response, NextFunction } from 'express';
import { checkSlidingWindow, getCurrentCount } from './slidingWindow';
import { config } from '../../config';
import { RateLimitError } from '../../utils/errors';
import { enqueueEmail } from '../../queues/emailQueue';
import { getRedis } from '../../config/redis';
import { logger } from '../../utils/logger';

// Per-route endpoint limits (requests per minute per tenant)
// Configure your route limits here
const ENDPOINT_LIMITS: Record<string, number> = {
  'POST /tenants/:id/users': 50,
  'POST /tenants/:id/keys/rotate': 10,
  'GET /audit': 200,
  'GET /audit/verify': 20,
  default: 300,
};

function getEndpointLimit(method: string, routePath: string): number {
  const key = `${method} ${routePath}`;
  return ENDPOINT_LIMITS[key] ?? ENDPOINT_LIMITS['default']!;
}

function normalizeRoutePath(req: Request): string {
  // Use Express matched route pattern (e.g. /tenants/:id/users) not the actual path
  return req.route?.path ?? req.path;
}

export async function rateLimitMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (!req.tenant || !req.apiKey) {
    return next();
  }

  const tenantId = req.tenant.id;
  const apiKeyId = req.apiKey.id;
  const method = req.method;
  const routePath = normalizeRoutePath(req);

  try {
    // ── Tier 1: Burst protection (per API key, 50 req / 5s) ──────────────
    const burstKey = `rl:burst:${apiKeyId}`;
    const burstResult = await checkSlidingWindow(
      burstKey,
      config.rateLimit.burst.limit,
      config.rateLimit.burst.windowMs,
      'burst'
    );

    setRateLimitHeaders(res, burstResult.limit, burstResult.remaining, burstResult.resetInSeconds);

    if (!burstResult.allowed) {
      // Track breach
      const redis = getRedis();
      await redis.incr(`rl:breaches:${tenantId}`);
      throw new RateLimitError({
        tier: 'burst',
        limit: burstResult.limit,
        current: burstResult.current,
        resetInSeconds: burstResult.resetInSeconds,
      });
    }

    // ── Tier 2: Endpoint limit (per tenant per route, configurable) ───────
    const endpointLimit = getEndpointLimit(method, routePath);
    const endpointKey = `rl:endpoint:${tenantId}:${method}:${encodeURIComponent(routePath)}`;
    const endpointResult = await checkSlidingWindow(
      endpointKey,
      endpointLimit,
      60_000,
      'endpoint'
    );

    // Update headers with the more restrictive remaining
    if (endpointResult.remaining < burstResult.remaining) {
      setRateLimitHeaders(res, endpointResult.limit, endpointResult.remaining, endpointResult.resetInSeconds);
    }

    if (!endpointResult.allowed) {
      // Track breach
      const redis = getRedis();
      await redis.incr(`rl:breaches:${tenantId}`);
      throw new RateLimitError({
        tier: 'endpoint',
        limit: endpointResult.limit,
        current: endpointResult.current,
        resetInSeconds: endpointResult.resetInSeconds,
      });
    }

    // ── Tier 3: Global limit (per tenant, 1000 req / min) ─────────────────
    const globalKey = `rl:global:${tenantId}`;
    const globalResult = await checkSlidingWindow(
      globalKey,
      config.rateLimit.global.limit,
      config.rateLimit.global.windowMs,
      'global'
    );

    if (globalResult.remaining < endpointResult.remaining) {
      setRateLimitHeaders(res, globalResult.limit, globalResult.remaining, globalResult.resetInSeconds);
    }

    if (!globalResult.allowed) {
      // Track breach
      const redis = getRedis();
      await redis.incr(`rl:breaches:${tenantId}`);
      throw new RateLimitError({
        tier: 'global',
        limit: globalResult.limit,
        current: globalResult.current,
        resetInSeconds: globalResult.resetInSeconds,
      });
    }

    // ── Warning email at 80% of global limit ──────────────────────────────
    await checkAndSendWarning(tenantId, globalKey, globalResult.current);

    next();
  } catch (error) {
    next(error);
  }
}

function setRateLimitHeaders(
  res: Response,
  limit: number,
  remaining: number,
  resetInSeconds: number
): void {
  const resetTimestamp = Math.floor(Date.now() / 1000) + resetInSeconds;
  res.setHeader('X-RateLimit-Limit', limit);
  res.setHeader('X-RateLimit-Remaining', Math.max(0, remaining));
  res.setHeader('X-RateLimit-Reset', resetTimestamp);
}

async function checkAndSendWarning(
  tenantId: string,
  globalKey: string,
  currentCount: number
): Promise<void> {
  const threshold = Math.floor(config.rateLimit.global.limit * config.rateLimit.warningThreshold);

  if (currentCount < threshold) return;

  const redis = getRedis();
  const warnCooldownKey = `rl:warn:${tenantId}`;

  // Check if we already sent a warning in the cooldown period
  const alreadyWarned = await redis.get(warnCooldownKey);
  if (alreadyWarned) return;

  // Set cooldown flag (1 hour TTL)
  await redis.set(warnCooldownKey, '1', 'PX', config.rateLimit.warningCooldownMs);

  // Enqueue warning email (non-blocking)
  enqueueEmail('ratelimit.warning', {
    tenantId,
    currentCount,
    limit: config.rateLimit.global.limit,
    threshold: config.rateLimit.warningThreshold * 100,
  }).catch((err) => {
    logger.error('Failed to enqueue rate limit warning email', { error: err, tenantId });
  });
}
