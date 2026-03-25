import { createApp } from './app';
import { config } from './config';
import { connectDatabase, disconnectDatabase } from './config/prisma';
import { connectRedis, disconnectRedis } from './config/redis';
import { initMailer } from './modules/email/mailer';
import { startEmailWorker } from './queues/emailWorker';
import { logger } from './utils/logger';

async function bootstrap(): Promise<void> {
  logger.info('Starting Velozity API...', { env: config.nodeEnv });

  // Connect to infrastructure
  await connectDatabase();
  await connectRedis();
  await initMailer();

  // Start email worker
  const emailWorker = startEmailWorker();

  // Start HTTP server
  const app = createApp();
  const server = app.listen(config.port, () => {
    logger.info(`Server listening on port ${config.port}`);
  });

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await emailWorker.close();
      await disconnectDatabase();
      await disconnectRedis();
      logger.info('Shutdown complete');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { reason });
  });

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', { error: err.message, stack: err.stack });
    process.exit(1);
  });
}

bootstrap().catch((err) => {
  console.error('Bootstrap failed:', err);
  process.exit(1);
});
