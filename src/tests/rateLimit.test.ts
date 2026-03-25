/**
 * Integration tests for the Sliding Window Rate Limiter.
 *
 * These tests require a running Redis instance.
 * Set REDIS_URL env var or use the default redis://localhost:6379.
 *
 * Key scenarios tested:
 *  1. Allows requests under the limit
 *  2. Blocks requests over the limit
 *  3. Window boundary — old requests age out, new ones are allowed
 *  4. Burst tier operates independently from global tier
 *  5. Concurrent requests don't cause race conditions (Lua atomicity)
 */
import IORedis from 'ioredis';
import { checkSlidingWindow } from '../modules/rateLimit/slidingWindow';

const TEST_REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
let redis: IORedis;

beforeAll(async () => {
  redis = new IORedis(TEST_REDIS_URL);
  await redis.ping(); // Fail fast if Redis not available
});

afterAll(async () => {
  await redis.quit();
});

beforeEach(async () => {
  // Clean up test keys
  const keys = await redis.keys('test:rl:*');
  if (keys.length > 0) {
    await redis.del(...keys);
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Sliding Window Rate Limiter', () => {
  describe('Basic allow/deny behaviour', () => {
    it('allows requests under the limit', async () => {
      const key = 'test:rl:basic-allow';
      const limit = 5;
      const windowMs = 5000;

      for (let i = 0; i < limit; i++) {
        const result = await checkSlidingWindow(key, limit, windowMs, 'global');
        expect(result.allowed).toBe(true);
        expect(result.current).toBe(i + 1);
      }
    });

    it('blocks the (limit + 1)th request', async () => {
      const key = 'test:rl:basic-block';
      const limit = 5;
      const windowMs = 5000;

      for (let i = 0; i < limit; i++) {
        await checkSlidingWindow(key, limit, windowMs, 'global');
      }

      const result = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(result.allowed).toBe(false);
      expect(result.current).toBe(limit);
    });

    it('returns correct remaining count', async () => {
      const key = 'test:rl:remaining';
      const limit = 10;
      const windowMs = 5000;

      const result1 = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(result1.remaining).toBe(9);

      const result2 = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(result2.remaining).toBe(8);
    });

    it('returns resetInSeconds > 0 when blocked', async () => {
      const key = 'test:rl:reset-time';
      const limit = 2;
      const windowMs = 5000;

      await checkSlidingWindow(key, limit, windowMs, 'global');
      await checkSlidingWindow(key, limit, windowMs, 'global');
      const blocked = await checkSlidingWindow(key, limit, windowMs, 'global');

      expect(blocked.allowed).toBe(false);
      expect(blocked.resetInSeconds).toBeGreaterThan(0);
      expect(blocked.resetInSeconds).toBeLessThanOrEqual(5);
    });
  });

  describe('Window boundary behaviour (key fixed vs sliding distinction)', () => {
    it('allows new requests as old ones age out of the window', async () => {
      /**
       * This is the critical test that differentiates sliding window from fixed window.
       *
       * Scenario:
       *   - Window: 500ms, Limit: 3
       *   - Send 3 requests at t=0 (fills window)
       *   - At t=0, a 4th request is blocked
       *   - Wait 600ms (window slides past the first 3 requests)
       *   - At t=600ms, a new request should be ALLOWED because the old ones aged out
       *
       * A fixed window counter would NOT allow this if the counter reset hasn't happened yet.
       */
      const key = 'test:rl:window-boundary';
      const limit = 3;
      const windowMs = 500; // Short window for testing

      // Fill the window
      for (let i = 0; i < limit; i++) {
        const r = await checkSlidingWindow(key, limit, windowMs, 'global');
        expect(r.allowed).toBe(true);
      }

      // Should be blocked now
      const blocked = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(blocked.allowed).toBe(false);

      // Wait for the window to slide past the initial requests
      await sleep(windowMs + 100);

      // Now should be allowed again — old entries have aged out
      const allowed = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(allowed.allowed).toBe(true);
      expect(allowed.current).toBe(1); // Only this new request is in the window
    });

    it('does not reset count abruptly at window boundary (unlike fixed window)', async () => {
      /**
       * Send requests near the end of the window, then at the start of the next window.
       * In a fixed window, all counters reset at the boundary allowing a burst.
       * In sliding window, requests made just before the boundary are still counted.
       */
      const key = 'test:rl:no-boundary-burst';
      const limit = 4;
      const windowMs = 600;

      // Send 2 requests at t=0
      await checkSlidingWindow(key, limit, windowMs, 'global');
      await checkSlidingWindow(key, limit, windowMs, 'global');

      // Wait until we're near the boundary (400ms — requests at t=0 will age out at t=600ms)
      await sleep(400);

      // Send 2 more requests at t=400ms
      await checkSlidingWindow(key, limit, windowMs, 'global');
      await checkSlidingWindow(key, limit, windowMs, 'global');

      // At t=400ms, we've sent 4 total — now at limit. 5th should be blocked.
      const blocked = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(blocked.allowed).toBe(false);

      // Wait until t=700ms — first 2 requests (t=0) have aged out
      // but the t=400ms requests are still in window (age out at t=1000ms)
      await sleep(300);

      // Now we have 2 requests in the window (those from t=400ms)
      // We should be able to add 2 more before hitting the limit
      const r1 = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(r1.allowed).toBe(true);

      const r2 = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(r2.allowed).toBe(true);

      // But the 3rd should be blocked (4 in window: 2 from t=400ms + 2 just added)
      const r3 = await checkSlidingWindow(key, limit, windowMs, 'global');
      expect(r3.allowed).toBe(false);
    });
  });

  describe('Tier separation', () => {
    it('burst and global tiers use different keys and do not interfere', async () => {
      const burstKey = 'test:rl:tier-burst';
      const globalKey = 'test:rl:tier-global';
      const burstLimit = 3;
      const globalLimit = 10;
      const windowMs = 5000;

      // Fill burst limit
      for (let i = 0; i < burstLimit; i++) {
        const r = await checkSlidingWindow(burstKey, burstLimit, windowMs, 'burst');
        expect(r.allowed).toBe(true);
      }

      // Burst is blocked
      const burstBlocked = await checkSlidingWindow(burstKey, burstLimit, windowMs, 'burst');
      expect(burstBlocked.allowed).toBe(false);
      expect(burstBlocked.tier).toBe('burst');

      // Global should still be fine
      const globalAllowed = await checkSlidingWindow(globalKey, globalLimit, windowMs, 'global');
      expect(globalAllowed.allowed).toBe(true);
    });
  });

  describe('Concurrent requests (atomicity)', () => {
    it('handles concurrent requests without exceeding limit due to race conditions', async () => {
      /**
       * Fire 10 concurrent requests against a limit of 5.
       * Exactly 5 should be allowed, exactly 5 should be denied.
       * The Lua script ensures atomicity — no race between check and insert.
       */
      const key = 'test:rl:concurrent';
      const limit = 5;
      const windowMs = 5000;

      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          checkSlidingWindow(key, limit, windowMs, 'global')
        )
      );

      const allowed = results.filter((r: any) => r.allowed).length;
      const denied = results.filter((r: any) => !r.allowed).length;

      expect(allowed).toBe(5);
      expect(denied).toBe(5);
    });
  });
});
