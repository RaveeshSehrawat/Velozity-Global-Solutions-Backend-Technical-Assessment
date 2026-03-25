/**
 * Seed Script
 * Creates: 2 tenants, 3 users each (1 Owner + 2 Members),
 * 10+ audit log entries with a valid chain, rate limit Redis scenarios.
 *
 * Run: npm run seed
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import IORedis from 'ioredis';
import { generateRawApiKey, hashApiKey } from '../utils/apiKey';
import { createAuditEntry } from '../modules/audit/auditService';
import { logger } from '../utils/logger';

const prisma = new PrismaClient();
const redis = new IORedis(process.env.REDIS_URL ?? 'redis://localhost:6379');

interface SeedTenant {
  name: string;
  ownerEmail: string;
  members: string[];
}

const TENANTS: SeedTenant[] = [
  {
    name: 'Acme Corporation',
    ownerEmail: 'owner@acme.com',
    members: ['alice@acme.com', 'bob@acme.com'],
  },
  {
    name: 'Globex Systems',
    ownerEmail: 'owner@globex.com',
    members: ['charlie@globex.com', 'diana@globex.com'],
  },
];

async function seedTenant(tenantData: SeedTenant): Promise<{
  tenantId: string;
  rawKey: string;
  prefix: string;
}> {
  console.log(`\n📦 Creating tenant: ${tenantData.name}`);

  const { rawKey, prefix } = generateRawApiKey();
  const keyHash = await hashApiKey(rawKey);

  const result = await prisma.$transaction(async (tx) => {
    const tenant = await tx.tenant.create({
      data: { name: tenantData.name },
    });

    const owner = await tx.user.create({
      data: { tenantId: tenant.id, email: tenantData.ownerEmail, role: 'OWNER' },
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

    // Audit: tenant created
    await createAuditEntry(
      {
        tenantId: tenant.id,
        userId: owner.id,
        apiKeyId: apiKey.id,
        action: 'TENANT_CREATED',
        resourceType: 'tenant',
        resourceId: tenant.id,
        newValue: { name: tenant.name },
        ipAddress: '127.0.0.1',
      },
      tx
    );

    // Audit: owner created
    await createAuditEntry(
      {
        tenantId: tenant.id,
        userId: owner.id,
        apiKeyId: apiKey.id,
        action: 'USER_CREATED',
        resourceType: 'user',
        resourceId: owner.id,
        newValue: { email: owner.email, role: 'OWNER' },
        ipAddress: '127.0.0.1',
      },
      tx
    );

    // Create member users
    const members = [];
    for (const memberEmail of tenantData.members) {
      const member = await tx.user.create({
        data: { tenantId: tenant.id, email: memberEmail, role: 'MEMBER' },
      });

      await createAuditEntry(
        {
          tenantId: tenant.id,
          userId: owner.id,
          apiKeyId: apiKey.id,
          action: 'USER_INVITED',
          resourceType: 'user',
          resourceId: member.id,
          newValue: { email: member.email, role: 'MEMBER' },
          ipAddress: '127.0.0.1',
        },
        tx
      );

      members.push(member);
    }

    // Additional audit entries to meet the 10+ requirement
    await createAuditEntry(
      {
        tenantId: tenant.id,
        userId: owner.id,
        apiKeyId: apiKey.id,
        action: 'KEY_CREATED',
        resourceType: 'api_key',
        resourceId: apiKey.id,
        newValue: { prefix, createdAt: new Date().toISOString() },
        ipAddress: '127.0.0.1',
      },
      tx
    );

    return { tenant, owner, apiKey, members };
  });

  console.log(`  ✅ Tenant ID: ${result.tenant.id}`);
  console.log(`  👤 Owner: ${result.owner.email}`);
  console.log(`  👥 Members: ${result.members.map((m) => m.email).join(', ')}`);
  console.log(`  🔑 API Key prefix: ${prefix}`);
  console.log(`  🔑 RAW API KEY (save this!): ${rawKey}`);

  return { tenantId: result.tenant.id, rawKey, prefix };
}

async function seedRedisRateLimitScenarios(tenantIds: string[]): Promise<void> {
  console.log('\n⚡ Seeding Redis rate limit scenarios...');

  for (const tenantId of tenantIds) {
    // Pre-populate some rate limit counters for testing (not at limit, but some traffic)
    const now = Date.now();
    const globalKey = `rl:global:${tenantId}`;

    // Add 50 fake requests spread over the last 30 seconds (well within 1000/min limit)
    const pipeline = redis.pipeline();
    for (let i = 0; i < 50; i++) {
      const ts = now - (i * 600); // spread over 30 seconds
      pipeline.zadd(globalKey, ts, `seed-${i}-${tenantId}`);
    }
    pipeline.expire(globalKey, 120);
    await pipeline.exec();

    console.log(`  ✅ Tenant ${tenantId.slice(0, 8)}: 50 requests in sliding window`);
  }
}

async function cleanDatabase(): Promise<void> {
  console.log('\n🧹 Cleaning existing data...');
  // Order matters due to foreign keys
  await prisma.emailDeliveryLog.deleteMany();
  // Note: audit_logs has a trigger preventing DELETE in production.
  // In seed, we use raw SQL to bypass it.
  await prisma.$executeRaw`DELETE FROM audit_logs`;
  await prisma.apiKey.deleteMany();
  await prisma.user.deleteMany();
  await prisma.tenant.deleteMany();
  console.log('  ✅ Database cleaned');
}

async function main(): Promise<void> {
  console.log('🌱 Starting seed script...\n');

  await cleanDatabase();

  const createdTenants: Array<{ tenantId: string; rawKey: string; prefix: string }> = [];

  for (const tenantData of TENANTS) {
    const result = await seedTenant(tenantData);
    createdTenants.push(result);
  }

  await seedRedisRateLimitScenarios(createdTenants.map((t) => t.tenantId));

  console.log('\n✅ Seed complete!\n');
  console.log('='.repeat(60));
  console.log('SAVE THESE API KEYS — they will not be shown again:');
  console.log('='.repeat(60));

  for (const t of createdTenants) {
    console.log(`Tenant ${t.tenantId.slice(0, 8)}: ${t.rawKey}`);
  }

  console.log('='.repeat(60));
}

main()
  .catch((err) => {
    console.error('Seed failed:', err);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
    await redis.quit();
  });
