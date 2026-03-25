import { Queue, QueueEvents } from 'bullmq';
import { config } from '../config';
import { logger } from '../utils/logger';
import IORedis from 'ioredis';

/**
 * Why BullMQ over legacy Bull:
 *  - Built with TypeScript-first design — full type safety out of the box
 *  - Active maintenance and modern Redis Streams API support
 *  - Better worker isolation and concurrency model
 *  - Built-in rate limiting and priority queues
 *  - Cleaner API for dead-letter queue handling via failed job events
 */

// BullMQ requires its own Redis connection (not shared with rate limiter)
// to avoid blocking operations interfering with each other
const connection = new IORedis(config.redisUrl, {
  maxRetriesPerRequest: null, // Required by BullMQ
  enableReadyCheck: false,
});

export const EMAIL_QUEUE_NAME = 'email';
export const EMAIL_DLQ_NAME = 'email_dlq';

export const emailQueue = new Queue(EMAIL_QUEUE_NAME, {
  connection,
  defaultJobOptions: {
    attempts: 3,
    backoff: {
      type: 'exponential',
      delay: 2000, // 2s, 4s, 8s
    },
    removeOnComplete: { count: 100 },
    removeOnFail: false, // Keep failed jobs for DLQ processing
  },
});

export const emailDLQ = new Queue(EMAIL_DLQ_NAME, {
  connection: new IORedis(config.redisUrl, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  }),
});

export interface EmailJobData {
  template: string;
  to: string;
  data: Record<string, unknown>;
  tenantId: string;
  deliveryLogId: string;
}

/**
 * Enqueue an email job.
 * Called from route handlers — never sends email synchronously.
 */
export async function enqueueEmail(
  template: string,
  payload: Record<string, unknown>
): Promise<string> {
  // We resolve to/tenantId from the payload — each template type
  // has a known structure
  const to = resolveRecipient(template, payload);
  const tenantId = (payload.tenantId as string) ?? 'system';

  // Create delivery log entry first (PENDING status)
  const { prisma } = await import('../config/prisma');
  const log = await prisma.emailDeliveryLog.create({
    data: {
      tenantId,
      recipient: to,
      template,
      status: 'PENDING',
      attemptCount: 0,
    },
  });

  const jobData: EmailJobData = {
    template,
    to,
    data: payload,
    tenantId,
    deliveryLogId: log.id,
  };

  const job = await emailQueue.add(template, jobData, {
    jobId: `email:${log.id}`,
  });

  // Store jobId reference
  await prisma.emailDeliveryLog.update({
    where: { id: log.id },
    data: { jobId: job.id },
  });

  logger.info('Email job enqueued', { template, to, jobId: job.id, deliveryLogId: log.id });
  return job.id!;
}

function resolveRecipient(template: string, payload: Record<string, unknown>): string {
  switch (template) {
    case 'user.invited':
      return payload.inviteeEmail as string;
    case 'key.rotated':
      return payload.ownerEmail as string;
    case 'ratelimit.warning':
      // For warnings, we'd look up the tenant owner email
      // Handled inside the worker where we have DB access
      return payload.ownerEmail as string ?? 'system@velozity.dev';
    default:
      return payload.to as string ?? 'system@velozity.dev';
  }
}

export { connection as emailQueueConnection };
