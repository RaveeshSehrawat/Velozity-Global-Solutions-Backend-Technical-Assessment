import { Router, Request, Response } from 'express';
import { prisma } from '../../config/prisma';
import { getRedis } from '../../config/redis';
import { emailQueue, emailDLQ } from '../../queues/emailQueue';
import { internalAuthMiddleware } from '../../middleware/auth';
import { getAverageResponseTime } from '../../middleware/responseTime';
import { sendSuccess } from '../../utils/response';

const router = Router();
router.use(internalAuthMiddleware);

// GET /health
router.get('/', async (_req: Request, res: Response) => {
  const results = await Promise.allSettled([
    prisma.$queryRaw`SELECT 1`,
    getRedis().ping(),
    emailQueue.getJobCounts('waiting', 'active', 'delayed'),
    emailDLQ.getJobCounts('waiting', 'active'),
    getAverageResponseTime(),
  ]);

  const dbOk = results[0].status === 'fulfilled';
  const redisOk = results[1].status === 'fulfilled';
  const queueCounts = results[2].status === 'fulfilled'
    ? (results[2].value as Record<string, number>)
    : null;
  const dlqCounts = results[3].status === 'fulfilled'
    ? (results[3].value as Record<string, number>)
    : null;
  const avgResponseTime = results[4].status === 'fulfilled'
    ? (results[4].value as number)
    : null;

  const allHealthy = dbOk && redisOk;

  res.status(allHealthy ? 200 : 503).json({
    data: {
      status: allHealthy ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      components: {
        api: { status: 'up' },
        database: { status: dbOk ? 'up' : 'down' },
        redis: { status: redisOk ? 'up' : 'down' },
      },
      queues: {
        email: {
          pending: (queueCounts?.waiting ?? 0) + (queueCounts?.delayed ?? 0),
          active: queueCounts?.active ?? 0,
        },
        deadLetter: {
          pending: (dlqCounts?.waiting ?? 0),
          active: dlqCounts?.active ?? 0,
        },
      },
      performance: {
        avgResponseTimeMs: avgResponseTime,
        windowSeconds: 60,
      },
    },
  });
});

// GET /metrics — Per-tenant usage for the current billing period
router.get('/metrics', async (req: Request, res: Response) => {
  const redis = getRedis();
  const now = new Date();
  const billingStart = new Date(now.getFullYear(), now.getMonth(), 1); // Start of month

  // Get all tenants
  const tenants = await prisma.tenant.findMany({
    select: { id: true, name: true },
  });

  const metricsData = await Promise.all(
    tenants.map(async (tenant) => {
      // Total requests this billing period (from Redis tracking)
      const requestKey = `metrics:requests:${tenant.id}:${billingStart.getTime()}`;
      const totalRequests = await redis.get(requestKey).then((v) => parseInt(v ?? '0', 10));

      // Requests by action/endpoint (proxy via audit log actions)
      const byAction = await prisma.auditLog.groupBy({
        by: ['action'],
        where: {
          tenantId: tenant.id,
          createdAt: { gte: billingStart },
        },
        _count: { action: true },
      });

      // Email delivery success rate
      const emailStats = await prisma.emailDeliveryLog.groupBy({
        by: ['status'],
        where: {
          tenantId: tenant.id,
          createdAt: { gte: billingStart },
        },
        _count: { status: true },
      });

      const emailTotal = emailStats.reduce((sum, s) => sum + s._count.status, 0);
      const emailSent = emailStats.find((s) => s.status === 'SENT')?._count.status ?? 0;
      const emailSuccessRate = emailTotal > 0 ? Math.round((emailSent / emailTotal) * 100) : null;

      // Rate limit breaches (from Redis counter)
      const breachKey = `rl:breaches:${tenant.id}`;
      const breachCount = await redis.get(breachKey).then((v) => parseInt(v ?? '0', 10));

      return {
        tenantId: tenant.id,
        tenantName: tenant.name,
        billingPeriodStart: billingStart.toISOString(),
        totalRequests,
        requestsByAction: byAction.map((a) => ({
          action: a.action,
          count: a._count.action,
        })),
        rateLimitBreaches: breachCount,
        email: {
          total: emailTotal,
          sent: emailSent,
          successRate: emailSuccessRate !== null ? `${emailSuccessRate}%` : 'N/A',
        },
      };
    })
  );

  sendSuccess(res, { metrics: metricsData, generatedAt: now.toISOString() });
});

export default router;
