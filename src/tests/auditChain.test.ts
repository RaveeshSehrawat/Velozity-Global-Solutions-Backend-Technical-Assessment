/**
 * Integration tests for the Tamper-Evident Audit Chain.
 *
 * Requires a running PostgreSQL instance.
 *
 * Scenarios tested:
 *  1. Chain verifies as intact on clean data
 *  2. Tampering with any field breaks the chain at the tampered entry
 *  3. The genesis hash bootstraps correctly for the first entry
 *  4. Entries are always appended in order and hashes chain correctly
 */
import { PrismaClient } from '@prisma/client';
import { createAuditEntry, verifyAuditChain, GENESIS_HASH } from '../modules/audit/auditService';
import crypto from 'crypto';

const prisma = new PrismaClient({
  datasourceUrl: process.env.DATABASE_URL ?? 'postgresql://postgres:postgres@localhost:5432/velozity_test',
});

// Test tenant ID
const TEST_TENANT_ID = 'test-tenant-audit-' + Date.now();
const TEST_IP = '10.0.0.1';

async function setupTestTenant(): Promise<{ tenantId: string; userId: string }> {
  const tenant = await prisma.tenant.create({
    data: { id: TEST_TENANT_ID, name: `Test Tenant ${Date.now()}` },
  });

  const user = await prisma.user.create({
    data: {
      tenantId: tenant.id,
      email: `test-${Date.now()}@example.com`,
      role: 'OWNER',
    },
  });

  return { tenantId: tenant.id, userId: user.id };
}

async function cleanupTestTenant(tenantId: string): Promise<void> {
  // Bypass the trigger for test cleanup
  await prisma.$executeRaw`DELETE FROM audit_logs WHERE "tenantId" = ${tenantId}`;
  await prisma.user.deleteMany({ where: { tenantId } });
  await prisma.tenant.delete({ where: { id: tenantId } });
}

describe('Audit Chain Integrity', () => {
  let tenantId: string;
  let userId: string;

  beforeEach(async () => {
    const setup = await setupTestTenant();
    tenantId = setup.tenantId;
    userId = setup.userId;
  });

  afterEach(async () => {
    await cleanupTestTenant(tenantId);
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('returns intact with no entries', async () => {
    const result = await verifyAuditChain(tenantId);
    expect(result.intact).toBe(true);
    expect(result.totalEntries).toBe(0);
  });

  it('verifies a single entry chain', async () => {
    await createAuditEntry({
      tenantId,
      userId,
      action: 'USER_CREATED',
      resourceType: 'user',
      resourceId: userId,
      newValue: { email: 'test@example.com' },
      ipAddress: TEST_IP,
    });

    const result = await verifyAuditChain(tenantId);
    expect(result.intact).toBe(true);
    expect(result.totalEntries).toBe(1);
  });

  it('verifies a multi-entry chain remains intact', async () => {
    for (let i = 0; i < 10; i++) {
      await createAuditEntry({
        tenantId,
        userId,
        action: `ACTION_${i}`,
        resourceType: 'test',
        resourceId: `resource-${i}`,
        newValue: { index: i },
        ipAddress: TEST_IP,
      });
    }

    const result = await verifyAuditChain(tenantId);
    expect(result.intact).toBe(true);
    expect(result.totalEntries).toBe(10);
  });

  it('detects tampering when an entry\'s action field is modified', async () => {
    // Create 5 entries
    for (let i = 0; i < 5; i++) {
      await createAuditEntry({
        tenantId,
        userId,
        action: `ACTION_${i}`,
        resourceType: 'test',
        resourceId: `resource-${i}`,
        ipAddress: TEST_IP,
      });
    }

    // Verify intact before tampering
    const beforeTamper = await verifyAuditChain(tenantId);
    expect(beforeTamper.intact).toBe(true);

    // Directly tamper with entry #3's action using raw SQL (bypasses Prisma)
    const entries = await prisma.auditLog.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
    const entryToTamper = entries[2]; // Third entry (0-indexed)

    await prisma.$executeRaw`
      UPDATE audit_logs 
      SET action = 'TAMPERED_ACTION'
      WHERE id = ${entryToTamper.id}
    `;

    // Re-verify — should detect tampering
    const afterTamper = await verifyAuditChain(tenantId);
    expect(afterTamper.intact).toBe(false);
    expect(afterTamper.firstTamperedEntryId).toBe(entryToTamper.id);
  });

  it('detects tampering when an entry\'s newValue is modified', async () => {
    for (let i = 0; i < 3; i++) {
      await createAuditEntry({
        tenantId,
        userId,
        action: 'USER_UPDATED',
        resourceType: 'user',
        resourceId: userId,
        newValue: { field: `value-${i}` },
        ipAddress: TEST_IP,
      });
    }

    const entries = await prisma.auditLog.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });

    // Tamper with the second entry's newValue
    await prisma.$executeRaw`
      UPDATE audit_logs
      SET "newValue" = '{"field": "INJECTED_VALUE"}'::jsonb
      WHERE id = ${entries[1].id}
    `;

    const result = await verifyAuditChain(tenantId);
    expect(result.intact).toBe(false);
    expect(result.firstTamperedEntryId).toBe(entries[1].id);
  });

  it('reports the FIRST tampered entry, not the last', async () => {
    // Create 5 entries
    for (let i = 0; i < 5; i++) {
      await createAuditEntry({
        tenantId,
        userId,
        action: `ACTION_${i}`,
        resourceType: 'test',
        resourceId: `resource-${i}`,
        ipAddress: TEST_IP,
      });
    }

    const entries = await prisma.auditLog.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });

    // Tamper with entries 1 AND 3 — should report entry 1 as the first breach
    await prisma.$executeRaw`
      UPDATE audit_logs SET action = 'TAMPERED' WHERE id = ${entries[1].id}
    `;
    await prisma.$executeRaw`
      UPDATE audit_logs SET action = 'ALSO_TAMPERED' WHERE id = ${entries[3].id}
    `;

    const result = await verifyAuditChain(tenantId);
    expect(result.intact).toBe(false);
    expect(result.firstTamperedEntryId).toBe(entries[1].id);
  });

  it('first entry uses genesis hash as the previous hash', async () => {
    await createAuditEntry({
      tenantId,
      userId,
      action: 'TENANT_CREATED',
      resourceType: 'tenant',
      resourceId: tenantId,
      ipAddress: TEST_IP,
    });

    const entry = await prisma.auditLog.findFirst({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });

    expect(entry).not.toBeNull();

    // Manually compute what the hash should be
    const content = JSON.stringify({
      tenantId,
      userId,
      apiKeyId: null,
      action: 'TENANT_CREATED',
      resourceType: 'tenant',
      resourceId: tenantId,
      previousValue: null,
      newValue: null,
      ipAddress: TEST_IP,
      createdAt: entry!.createdAt.toISOString(),
    });

    const expectedHash = crypto
      .createHash('sha256')
      .update(content + GENESIS_HASH)
      .digest('hex');

    expect(entry!.chainHash).toBe(expectedHash);
  });

  it('DB trigger prevents direct UPDATE on audit_logs (append-only enforcement)', async () => {
    await createAuditEntry({
      tenantId,
      userId,
      action: 'TENANT_CREATED',
      resourceType: 'tenant',
      resourceId: tenantId,
      ipAddress: TEST_IP,
    });

    const entry = await prisma.auditLog.findFirst({ where: { tenantId } });
    expect(entry).not.toBeNull();

    // Attempt to UPDATE via Prisma — should fail due to DB trigger
    await expect(
      prisma.auditLog.update({
        where: { id: entry!.id },
        data: { action: 'HACKED' },
      })
    ).rejects.toThrow();
  });
});
