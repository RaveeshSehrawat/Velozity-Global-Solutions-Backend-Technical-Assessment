import crypto from 'crypto';
import * as argon2 from 'argon2';

const KEY_PREFIX = 'vgk_'; // velozity global key

/**
 * Generates a new raw API key.
 * Returns the raw key (shown only once) and its prefix (stored for identification).
 */
export function generateRawApiKey(): { rawKey: string; prefix: string } {
  const randomBytes = crypto.randomBytes(32).toString('hex');
  const rawKey = `${KEY_PREFIX}${randomBytes}`;
  const prefix = rawKey.substring(0, 12); // "vgk_" + 8 chars
  return { rawKey, prefix };
}

/**
 * Hash an API key using Argon2id for storage.
 * Argon2 is preferred over bcrypt for new systems — stronger memory-hard algorithm.
 */
export async function hashApiKey(rawKey: string): Promise<string> {
  return argon2.hash(rawKey, {
    type: argon2.argon2id,
    memoryCost: 65536,
    timeCost: 3,
    parallelism: 1,
  });
}

/**
 * Verify an incoming raw key against a stored hash.
 */
export async function verifyApiKey(rawKey: string, hash: string): Promise<boolean> {
  try {
    return await argon2.verify(hash, rawKey);
  } catch {
    return false;
  }
}

/**
 * Fast lookup hash for Redis/index lookups (not for security — use with stored hash for verification).
 * We store a SHA-256 of the key as a quick lookup index.
 */
export function quickHash(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}
