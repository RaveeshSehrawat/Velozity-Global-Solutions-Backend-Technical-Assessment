import { Request, Response, NextFunction } from 'express';
import { prisma } from '../config/prisma';
import { verifyApiKey } from '../utils/apiKey';
import { UnauthorizedError } from '../utils/errors';
import { logger } from '../utils/logger';

/**
 * Resolves tenant context from the Authorization Bearer token (raw API key).
 *
 * Security properties:
 * - We iterate active API keys for the extracted prefix to find the matching hash.
 * - Argon2 verification is intentional and slightly slow — this is by design.
 * - A key from Tenant A will never resolve Tenant B's context.
 * - Expired keys (past expiresAt) are rejected even if hash matches.
 */
export async function resolveTenantMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader?.startsWith('Bearer ')) {
      throw new UnauthorizedError('Missing or malformed Authorization header. Use: Bearer <api_key>');
    }

    const rawKey = authHeader.substring(7).trim();

    if (!rawKey || rawKey.length < 12) {
      throw new UnauthorizedError('Invalid API key format');
    }

    // Use the prefix (first 12 chars) to narrow down candidates
    const prefix = rawKey.substring(0, 12);

    const candidates = await prisma.apiKey.findMany({
      where: {
        keyPrefix: prefix,
        isActive: true,
      },
      include: {
        tenant: true,
        user: true,
      },
    });

    // Verify against each candidate (typically just 1)
    let matchedKey: typeof candidates[0] | null = null;

    for (const candidate of candidates) {
      const isValid = await verifyApiKey(rawKey, candidate.keyHash);
      if (isValid) {
        matchedKey = candidate;
        break;
      }
    }

    if (!matchedKey) {
      throw new UnauthorizedError('Invalid API key');
    }

    // Check grace period / expiry
    if (matchedKey.expiresAt && matchedKey.expiresAt < new Date()) {
      throw new UnauthorizedError('API key has expired. Please use your new key.');
    }

    // Attach context to request
    req.tenant = matchedKey.tenant;
    req.currentUser = matchedKey.user;
    req.apiKey = matchedKey;

    next();
  } catch (error) {
    next(error);
  }
}

/**
 * Middleware for internal endpoints (/health, /metrics).
 * Uses a separate INTERNAL_API_KEY env var — not tenant keys.
 */
export function internalAuthMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  const internalKey = process.env.INTERNAL_API_KEY;
  const providedKey = req.headers['x-internal-key'] as string | undefined;

  if (!providedKey || providedKey !== internalKey) {
    res.status(401).json({
      error: {
        code: 'UNAUTHORIZED',
        message: 'Invalid or missing X-Internal-Key header',
      },
    });
    return;
  }

  next();
}

/**
 * Middleware to enforce OWNER role on a route.
 * Must be used after resolveTenantMiddleware.
 */
export function requireOwner(
  req: Request,
  res: Response,
  next: NextFunction
): void {
  if (!req.currentUser) {
    res.status(401).json({ error: { code: 'UNAUTHORIZED', message: 'Not authenticated' } });
    return;
  }

  if (req.currentUser.role !== 'OWNER') {
    res.status(403).json({
      error: {
        code: 'FORBIDDEN',
        message: 'This action requires OWNER role',
      },
    });
    return;
  }

  next();
}
