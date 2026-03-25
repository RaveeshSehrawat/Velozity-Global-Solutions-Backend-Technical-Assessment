import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { resolveTenantMiddleware, requireOwner } from '../../middleware/auth';
import { rateLimitMiddleware } from '../rateLimit/rateLimitMiddleware';
import { createTenant, inviteUserToTenant, rotateApiKey } from './tenantService';
import { sendSuccess } from '../../utils/response';
import { ValidationError } from '../../utils/errors';
import { AuthenticatedRequest } from '../../types';
import { prisma } from '../../config/prisma';

const router = Router();

// ── Public: Create a new tenant (no auth required — bootstrapping) ──────────

router.post('/', async (req: Request, res: Response) => {
  const schema = z.object({
    name: z.string().min(2).max(100).trim(),
    ownerEmail: z.string().email(),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    throw new ValidationError('Invalid request body', parsed.error.flatten());
  }

  const ipAddress = (req.headers['x-forwarded-for'] as string) ?? req.socket.remoteAddress ?? '0.0.0.0';
  const result = await createTenant(parsed.data.name, parsed.data.ownerEmail, ipAddress);

  sendSuccess(res, result, 201);
});

// ── Protected: All routes below require auth ─────────────────────────────────

router.use(resolveTenantMiddleware);
router.use(rateLimitMiddleware);

// GET /tenants/me — Get current tenant info
router.get('/me', (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;
  sendSuccess(res, {
    tenant: auth.tenant,
    currentUser: {
      id: auth.currentUser.id,
      email: auth.currentUser.email,
      role: auth.currentUser.role,
    },
  });
});

// GET /tenants/me/users — List users in tenant (scoped to tenant)
router.get('/me/users', async (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;

  const users = await prisma.user.findMany({
    where: { tenantId: auth.tenant.id }, // Always scoped
    select: { id: true, email: true, role: true, createdAt: true },
    orderBy: { createdAt: 'asc' },
  });

  sendSuccess(res, { users });
});

// POST /tenants/me/users — Invite user to tenant (Owner only)
router.post('/me/users', requireOwner, async (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;

  const schema = z.object({
    email: z.string().email(),
    role: z.enum(['OWNER', 'MEMBER']).default('MEMBER'),
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    throw new ValidationError('Invalid request body', parsed.error.flatten());
  }

  const ipAddress = (req.headers['x-forwarded-for'] as string) ?? req.socket.remoteAddress ?? '0.0.0.0';

  const result = await inviteUserToTenant(
    auth.tenant.id,
    auth.currentUser.id,
    auth.currentUser.email,
    parsed.data.email,
    parsed.data.role,
    auth.apiKey.id,
    ipAddress
  );

  sendSuccess(res, result, 201);
});

// POST /tenants/me/keys/rotate — Rotate API key (Owner only)
router.post('/me/keys/rotate', requireOwner, async (req: Request, res: Response) => {
  const auth = req as AuthenticatedRequest;
  const ipAddress = (req.headers['x-forwarded-for'] as string) ?? req.socket.remoteAddress ?? '0.0.0.0';

  const result = await rotateApiKey(
    auth.tenant.id,
    auth.currentUser.id,
    auth.apiKey.id,
    auth.currentUser.email,
    auth.tenant.name,
    ipAddress
  );

  sendSuccess(res, result);
});

export default router;
