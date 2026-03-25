import { prisma } from '../../config/prisma';
import { generateRawApiKey, hashApiKey } from '../../utils/apiKey';
import { createAuditEntry } from '../audit/auditService';
import { enqueueEmail } from '../../queues/emailQueue';
import { config } from '../../config';
import { ConflictError, NotFoundError } from '../../utils/errors';
import { logger } from '../../utils/logger';

export interface CreateTenantResult {
  tenant: { id: string; name: string; createdAt: Date };
  owner: { id: string; email: string; role: string };
  apiKey: { id: string; prefix: string; rawKey: string; message: string };
}

/**
 * Create a new tenant with an owner user and initial API key.
 * The raw key is returned exactly once and never stored.
 */
export async function createTenant(
  name: string,
  ownerEmail: string,
  ipAddress: string
): Promise<CreateTenantResult> {
  // Check uniqueness
  const existing = await prisma.tenant.findUnique({ where: { name } });
  if (existing) {
    throw new ConflictError(`Tenant with name "${name}" already exists`);
  }

  const { rawKey, prefix } = generateRawApiKey();
  const keyHash = await hashApiKey(rawKey);

  const result = await prisma.$transaction(async (tx) => {
    const tenant = await tx.tenant.create({ data: { name } });

    const owner = await tx.user.create({
      data: { tenantId: tenant.id, email: ownerEmail, role: 'OWNER' },
    });

    const apiKey = await tx.apiKey.create({
      data: {
        tenantId: tenant.id,
        userId: owner.id,
        keyHash,
        keyPrefix: prefix,
        isActive: true,
      },
    });

    await createAuditEntry(
      {
        tenantId: tenant.id,
        userId: owner.id,
        apiKeyId: apiKey.id,
        action: 'TENANT_CREATED',
        resourceType: 'tenant',
        resourceId: tenant.id,
        newValue: { name: tenant.name, ownerEmail },
        ipAddress,
      },
      tx
    );

    return { tenant, owner, apiKey };
  });

  return {
    tenant: { id: result.tenant.id, name: result.tenant.name, createdAt: result.tenant.createdAt },
    owner: { id: result.owner.id, email: result.owner.email, role: result.owner.role },
    apiKey: {
      id: result.apiKey.id,
      prefix,
      rawKey,
      message: 'Store this key securely. It will never be shown again.',
    },
  };
}

export interface InviteUserResult {
  user: { id: string; email: string; role: string; tenantId: string };
}

/**
 * Invite a user to a tenant. Only owners can invite.
 * Triggers an async invitation email.
 */
export async function inviteUserToTenant(
  tenantId: string,
  inviterUserId: string,
  inviterEmail: string,
  inviteeEmail: string,
  role: 'OWNER' | 'MEMBER',
  apiKeyId: string,
  ipAddress: string
): Promise<InviteUserResult> {
  // Check uniqueness within tenant
  const existing = await prisma.user.findUnique({
    where: { tenantId_email: { tenantId, email: inviteeEmail } },
  });
  if (existing) {
    throw new ConflictError(`User ${inviteeEmail} already exists in this tenant`);
  }

  const tenant = await prisma.tenant.findUnique({ where: { id: tenantId } });
  if (!tenant) throw new NotFoundError('Tenant not found');

  const result = await prisma.$transaction(async (tx) => {
    const user = await tx.user.create({
      data: { tenantId, email: inviteeEmail, role },
    });

    await createAuditEntry(
      {
        tenantId,
        userId: inviterUserId,
        apiKeyId,
        action: 'USER_INVITED',
        resourceType: 'user',
        resourceId: user.id,
        newValue: { email: inviteeEmail, role },
        ipAddress,
      },
      tx
    );

    return user;
  });

  // Fire-and-forget email (queue-based, non-blocking)
  enqueueEmail('user.invited', {
    tenantId,
    tenantName: tenant.name,
    inviteeEmail,
    inviterEmail,
    role,
  }).catch((err) => logger.error('Failed to enqueue invite email', { error: err }));

  return {
    user: {
      id: result.id,
      email: result.email,
      role: result.role,
      tenantId: result.tenantId,
    },
  };
}

export interface RotateApiKeyResult {
  newKey: { id: string; prefix: string; rawKey: string };
  gracePeriodEndsAt: Date;
  message: string;
}

/**
 * Rotate an API key for a tenant.
 *
 * Key rotation strategy:
 *  1. Create a new active key
 *  2. Set old key's expiresAt = now + 15min (grace period)
 *  3. Old key remains valid during grace period for in-flight requests
 *  4. After 15 minutes the auth middleware will reject it
 */
export async function rotateApiKey(
  tenantId: string,
  userId: string,
  currentApiKeyId: string,
  ownerEmail: string,
  tenantName: string,
  ipAddress: string
): Promise<RotateApiKeyResult> {
  const { rawKey, prefix } = generateRawApiKey();
  const keyHash = await hashApiKey(rawKey);
  const gracePeriodEndsAt = new Date(Date.now() + config.apiKey.rotationGracePeriodMs);

  await prisma.$transaction(async (tx) => {
    // Expire the old key with grace period
    await tx.apiKey.update({
      where: { id: currentApiKeyId },
      data: { expiresAt: gracePeriodEndsAt },
    });

    // Create new key
    const newKey = await tx.apiKey.create({
      data: {
        tenantId,
        userId,
        keyHash,
        keyPrefix: prefix,
        isActive: true,
      },
    });

    await createAuditEntry(
      {
        tenantId,
        userId,
        apiKeyId: currentApiKeyId,
        action: 'KEY_ROTATED',
        resourceType: 'api_key',
        resourceId: newKey.id,
        previousValue: { keyId: currentApiKeyId, prefix: currentApiKeyId.slice(0, 8) },
        newValue: { keyId: newKey.id, prefix },
        ipAddress,
      },
      tx
    );

    return newKey;
  });

  // Notify owner via email queue
  enqueueEmail('key.rotated', {
    tenantId,
    tenantName,
    ownerEmail,
    keyPrefix: prefix,
    gracePeriodMinutes: config.apiKey.rotationGracePeriodMs / 60_000,
  }).catch((err) => logger.error('Failed to enqueue key rotation email', { error: err }));

  return {
    newKey: { id: '', prefix, rawKey },
    gracePeriodEndsAt,
    message: `Old key will expire at ${gracePeriodEndsAt.toISOString()}. Store the new key securely.`,
  };
}
