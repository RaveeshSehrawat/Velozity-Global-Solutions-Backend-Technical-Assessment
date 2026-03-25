import crypto from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { prisma } from '../../config/prisma';
import { logger } from '../../utils/logger';

const GENESIS_HASH = crypto.createHash('sha256').update('VELOZITY_GENESIS').digest('hex');

export type AuditAction =
  | 'TENANT_CREATED'
  | 'USER_CREATED'
  | 'USER_INVITED'
  | 'KEY_CREATED'
  | 'KEY_ROTATED'
  | 'KEY_EXPIRED';

export interface CreateAuditEntryParams {
  tenantId: string;
  userId?: string;
  apiKeyId?: string;
  action: AuditAction | string;
  resourceType: string;
  resourceId: string;
  previousValue?: Prisma.InputJsonValue | null;
  newValue?: Prisma.InputJsonValue | null;
  ipAddress: string;
}

/**
 * Computes the chain hash for an audit entry.
 *
 * Chain hash = SHA-256(JSON(entryContent) + previousChainHash)
 *
 * This creates a cryptographic linked list. If any entry's content is
 * tampered with, its hash changes, which cascades to invalidate all
 * subsequent hashes in the chain for that tenant.
 */
function computeChainHash(
  entry: Omit<CreateAuditEntryParams, 'tenantId'> & {
    tenantId: string;
    createdAt: string;
  },
  previousHash: string
): string {
  const content = JSON.stringify({
    tenantId: entry.tenantId,
    userId: entry.userId ?? null,
    apiKeyId: entry.apiKeyId ?? null,
    action: entry.action,
    resourceType: entry.resourceType,
    resourceId: entry.resourceId,
    previousValue: entry.previousValue ?? null,
    newValue: entry.newValue ?? null,
    ipAddress: entry.ipAddress,
    createdAt: entry.createdAt,
  });

  return crypto
    .createHash('sha256')
    .update(content + previousHash)
    .digest('hex');
}

/**
 * Creates an audit log entry within a transaction.
 *
 * IMPORTANT: Always call this inside the same transaction as the operation
 * being audited. This ensures the audit entry is never missing even if the
 * outer transaction rolls back.
 *
 * @param params - Audit entry parameters
 * @param tx - Prisma transaction client (or the regular prisma client)
 */
export async function createAuditEntry(
  params: CreateAuditEntryParams,
  tx: Prisma.TransactionClient | PrismaClient = prisma
): Promise<void> {
  try {
    // Get the last entry for this tenant to chain from
    const lastEntry = await (tx as PrismaClient).auditLog.findFirst({
      where: { tenantId: params.tenantId },
      orderBy: { createdAt: 'desc' },
      select: { chainHash: true },
    });

    const previousHash = lastEntry?.chainHash ?? GENESIS_HASH;
    const createdAt = new Date().toISOString();

    const chainHash = computeChainHash(
      { ...params, createdAt },
      previousHash
    );

    await (tx as PrismaClient).auditLog.create({
      data: {
        tenantId: params.tenantId,
        userId: params.userId ?? null,
        apiKeyId: params.apiKeyId ?? null,
        action: params.action,
        resourceType: params.resourceType,
        resourceId: params.resourceId,
        previousValue: params.previousValue,
        newValue: params.newValue,
        ipAddress: params.ipAddress,
        chainHash,
        createdAt: new Date(createdAt),
      },
    });
  } catch (error) {
    logger.error('Failed to create audit entry', { error, params });
    throw error;
  }
}

/**
 * Verifies the entire audit chain for a tenant.
 * Recomputes every hash from scratch and compares to stored values.
 */
export async function verifyAuditChain(tenantId: string): Promise<{
  intact: boolean;
  totalEntries: number;
  firstTamperedEntryId?: string;
  message: string;
}> {
  const entries = await prisma.auditLog.findMany({
    where: { tenantId },
    orderBy: { createdAt: 'asc' },
  });

  if (entries.length === 0) {
    return {
      intact: true,
      totalEntries: 0,
      message: 'No audit entries found for this tenant',
    };
  }

  let previousHash = GENESIS_HASH;

  for (const entry of entries) {
    const expectedHash = computeChainHash(
      {
        tenantId: entry.tenantId,
        userId: entry.userId ?? undefined,
        apiKeyId: entry.apiKeyId ?? undefined,
        action: entry.action,
        resourceType: entry.resourceType,
        resourceId: entry.resourceId,
        previousValue: entry.previousValue as Record<string, unknown> | null,
        newValue: entry.newValue as Record<string, unknown> | null,
        ipAddress: entry.ipAddress,
        createdAt: entry.createdAt.toISOString(),
      },
      previousHash
    );

    if (expectedHash !== entry.chainHash) {
      return {
        intact: false,
        totalEntries: entries.length,
        firstTamperedEntryId: entry.id,
        message: `Chain integrity violation detected at entry ${entry.id}`,
      };
    }

    previousHash = entry.chainHash;
  }

  return {
    intact: true,
    totalEntries: entries.length,
    message: `Audit chain verified successfully (${entries.length} entries)`,
  };
}

export { GENESIS_HASH, computeChainHash };
