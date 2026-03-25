import { Worker, Job } from 'bullmq';
import IORedis from 'ioredis';
import { config } from '../config';
import { EMAIL_QUEUE_NAME, EMAIL_DLQ_NAME, EmailJobData, emailDLQ } from './emailQueue';
import { renderTemplate, TemplateName } from '../modules/email/templates';
import { sendEmail } from '../modules/email/mailer';
import { prisma } from '../config/prisma';
import { logger } from '../utils/logger';

const connection = new IORedis(config.redisUrl, {
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

async function processEmailJob(job: Job<EmailJobData>): Promise<void> {
  const { template, to, data, deliveryLogId } = job.data;

  logger.info('Processing email job', {
    jobId: job.id,
    template,
    to,
    attempt: job.attemptsMade + 1,
  });

  // Increment attempt count in delivery log
  await prisma.emailDeliveryLog.update({
    where: { id: deliveryLogId },
    data: {
      attemptCount: { increment: 1 },
      status: 'PENDING',
    },
  });

  // Render the template
  let rendered: ReturnType<typeof renderTemplate>;
  try {
    rendered = renderTemplate(template as TemplateName, data as unknown as Parameters<typeof renderTemplate>[1]);
  } catch (err) {
    throw new Error(`Template render failed for "${template}": ${(err as Error).message}`);
  }

  // Send
  const result = await sendEmail(to, rendered);

  if (!result.success) {
    // Update log as failed (will be retried by BullMQ)
    await prisma.emailDeliveryLog.update({
      where: { id: deliveryLogId },
      data: {
        status: 'FAILED',
        errorMessage: result.error,
      },
    });
    throw new Error(`Email send failed: ${result.error}`);
  }

  // Mark as sent
  await prisma.emailDeliveryLog.update({
    where: { id: deliveryLogId },
    data: {
      status: 'SENT',
      previewUrl: result.previewUrl ?? null,
      errorMessage: null,
    },
  });

  logger.info('Email job completed', {
    jobId: job.id,
    template,
    to,
    previewUrl: result.previewUrl,
  });
}

export function startEmailWorker(): Worker<EmailJobData> {
  const worker = new Worker<EmailJobData>(
    EMAIL_QUEUE_NAME,
    processEmailJob,
    {
      connection,
      concurrency: 5,
    }
  );

  worker.on('completed', (job) => {
    logger.info('Email job completed successfully', { jobId: job.id });
  });

  worker.on('failed', async (job, err) => {
    if (!job) return;

    const isLastAttempt = job.attemptsMade >= (job.opts.attempts ?? 3);

    logger.error('Email job failed', {
      jobId: job.id,
      template: job.data.template,
      attempt: job.attemptsMade,
      isLastAttempt,
      error: err.message,
    });

    // Move to Dead Letter Queue on final failure
    if (isLastAttempt) {
      try {
        await emailDLQ.add('dead-letter', {
          ...job.data,
          failedAt: new Date().toISOString(),
          finalError: err.message,
          totalAttempts: job.attemptsMade,
        });

        await prisma.emailDeliveryLog.update({
          where: { id: job.data.deliveryLogId },
          data: {
            status: 'DEAD_LETTERED',
            errorMessage: `Permanently failed after ${job.attemptsMade} attempts: ${err.message}`,
          },
        });

        logger.warn('Email job moved to DLQ', {
          jobId: job.id,
          deliveryLogId: job.data.deliveryLogId,
        });
      } catch (dlqErr) {
        logger.error('Failed to move job to DLQ', { error: dlqErr, jobId: job.id });
      }
    }
  });

  worker.on('error', (err) => {
    logger.error('Email worker error', { error: err.message });
  });

  logger.info('Email worker started');
  return worker;
}
