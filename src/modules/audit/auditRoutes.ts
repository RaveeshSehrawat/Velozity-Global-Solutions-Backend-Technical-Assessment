import { Router, Request, Response } from 'express';
import { prisma } from '../../config/prisma';
import { verifyAuditChain } from './auditService';
import { resolveTenantMiddleware } from '../../middleware/auth';
import { rateLimitMiddleware } from '../rateLimit/rateLimitMiddleware';
import { sendSuccess } from '../../utils/response';
import { AuthenticatedRequest, AuditLogFilter } from '../../types';
import { z } from 'zod';
import { ValidationError } from '../../utils/errors';

const router = Router();

router.use(resolveTenantMiddleware);
router.use(rateLimitMiddleware);

// GET /audit — Query audit logs with filters + cursor-based pagination
router.get('/', async (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;

  const querySchema = z.object({
    userId: z.string().uuid().optional(),
    action: z.string().optional(),
    resourceType: z.string().optional(),
    from: z.string().datetime().optional(),
    to: z.string().datetime().optional(),
    after: z.string().uuid().optional(), // cursor: ID of last seen entry
    limit: z.coerce.number().int().min(1).max(100).default(20),
  });

  const parsed = querySchema.safeParse(req.query);
  if (!parsed.success) {
    throw new ValidationError('Invalid query parameters', parsed.error.flatten());
  }

  const { userId, action, resourceType, from, to, after, limit } = parsed.data;

  // If cursor provided, get its createdAt for keyset pagination
  let cursorEntry: { createdAt: Date } | null = null;
  if (after) {
    cursorEntry = await prisma.auditLog.findUnique({
      where: { id: after, tenantId: auth.tenant.id },
      select: { createdAt: true },
    });
  }

  const where: Record<string, unknown> = {
    tenantId: auth.tenant.id,
    ...(userId ? { userId } : {}),
    ...(action ? { action } : {}),
    ...(resourceType ? { resourceType } : {}),
    ...(from || to
      ? {
          createdAt: {
            ...(from ? { gte: new Date(from) } : {}),
            ...(to ? { lte: new Date(to) } : {}),
          },
        }
      : {}),
    // Cursor-based: fetch entries created after the cursor's timestamp
    ...(cursorEntry
      ? { createdAt: { gt: cursorEntry.createdAt } }
      : {}),
  };

  const entries = await prisma.auditLog.findMany({
    where,
    orderBy: { createdAt: 'asc' },
    take: limit + 1, // Fetch one extra to determine if there's a next page
    select: {
      id: true,
      action: true,
      resourceType: true,
      resourceId: true,
      previousValue: true,
      newValue: true,
      ipAddress: true,
      chainHash: true,
      createdAt: true,
      userId: true,
      apiKeyId: true,
    },
  });

  const hasNextPage = entries.length > limit;
  const items = hasNextPage ? entries.slice(0, limit) : entries;
  const nextCursor = hasNextPage ? items[items.length - 1]?.id : null;

  sendSuccess(res, {
    items,
    pagination: {
      limit,
      hasNextPage,
      nextCursor,
    },
  });
});

// GET /audit/verify — Recompute and verify the entire chain
router.get('/verify', async (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;

  const result = await verifyAuditChain(auth.tenant.id);
  sendSuccess(res, result);
});

export default router;
