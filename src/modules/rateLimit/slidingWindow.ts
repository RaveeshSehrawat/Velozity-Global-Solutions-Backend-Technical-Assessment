import { getRedis } from '../../config/redis';
import { v4 as uuidv4 } from 'uuid';
import { RateLimitResult } from '../../types';

/**
 * Sliding Window Rate Limiter using Redis Sorted Sets.
 *
 * Algorithm:
 *  1. Each request adds a member to a sorted set: ZADD key <now_ms> <uuid>
 *  2. Remove all members older than the window: ZREMRANGEBYSCORE key 0 <now - windowMs>
 *  3. Count remaining members: ZCARD key → current count
 *  4. If count > limit → reject
 *  5. Set TTL on the key to avoid stale data accumulation
 *
 * Why sorted sets over simple counters:
 *  - Fixed window counters reset abruptly at window boundaries, allowing 2x burst
 *    (e.g. 1000 req at 00:59 + 1000 req at 01:00 = 2000 req in 2 seconds)
 *  - Sliding window tracks individual request timestamps, so the window truly
 *    "slides" with each request — no boundary exploitation possible.
 *
 * Trade-off: Uses more Redis memory than a counter (O(n) per key where n = requests
 * in window). For 1000 req/min at scale, this is acceptable and well-understood.
 */
export async function checkSlidingWindow(
  key: string,
  limit: number,
  windowMs: number,
  tier: 'global' | 'endpoint' | 'burst'
): Promise<RateLimitResult> {
  const redis = getRedis();
  const now = Date.now();
  const windowStart = now - windowMs;
  const member = uuidv4();

  // Use a Lua script for atomicity — prevents race conditions between
  // ZADD, ZREMRANGEBYSCORE, and ZCARD operations
  const luaScript = `
    local key = KEYS[1]
    local now = tonumber(ARGV[1])
    local window_start = tonumber(ARGV[2])
    local member = ARGV[3]
    local limit = tonumber(ARGV[4])
    local window_seconds = tonumber(ARGV[5])

    -- Remove expired entries
    redis.call('ZREMRANGEBYSCORE', key, 0, window_start)

    -- Count current entries
    local current = redis.call('ZCARD', key)

    -- Check limit BEFORE adding this request
    if current >= limit then
      -- Get oldest entry to compute reset time
      local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
      local oldest_score = 0
      if #oldest > 0 then
        oldest_score = tonumber(oldest[2])
      end
      return {current, oldest_score, 0}
    end

    -- Add this request
    redis.call('ZADD', key, now, member)
    redis.call('EXPIRE', key, window_seconds)

    local new_count = current + 1
    return {new_count, 0, 1}
  `;

  const result = await redis.eval(
    luaScript,
    1,
    key,
    now.toString(),
    windowStart.toString(),
    member,
    limit.toString(),
    Math.ceil(windowMs / 1000).toString()
  ) as [number, number, number];

  const [current, oldestScore, allowed] = result;

  let resetInSeconds: number;
  if (allowed === 0 && oldestScore > 0) {
    // When will the oldest entry leave the window?
    resetInSeconds = Math.ceil((oldestScore + windowMs - now) / 1000);
  } else {
    resetInSeconds = Math.ceil(windowMs / 1000);
  }

  return {
    allowed: allowed === 1,
    tier,
    limit,
    current,
    resetInSeconds: Math.max(0, resetInSeconds),
    remaining: Math.max(0, limit - current),
  };
}

/**
 * Get current count without modifying the sorted set.
 * Used for the rate limit warning threshold check.
 */
export async function getCurrentCount(
  key: string,
  windowMs: number
): Promise<number> {
  const redis = getRedis();
  const now = Date.now();
  const windowStart = now - windowMs;

  await redis.zremrangebyscore(key, 0, windowStart);
  return redis.zcard(key);
}
