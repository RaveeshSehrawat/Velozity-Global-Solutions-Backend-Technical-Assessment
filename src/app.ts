import express, { Application } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import 'express-async-errors';
import routes from './routes';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { responseTimeMiddleware } from './middleware/responseTime';
import { requestTrackingMiddleware } from './middleware/requestTracking';
import { logger } from './utils/logger';

export function createApp(): Application {
  const app = express();

  // Security headers
  app.use(helmet());
  app.use(cors());

  // Body parsing
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));

  // Response time tracking (for /health metrics)
  app.use(responseTimeMiddleware);

  // Request tracking (for metrics)
  app.use(requestTrackingMiddleware);

  // Request logging
  app.use((req, _res, next) => {
    logger.debug(`${req.method} ${req.path}`, {
      ip: req.ip,
      userAgent: req.headers['user-agent'],
    });
    next();
  });

  // Routes
  app.use('/api/v1', routes);

  // 404 and error handlers (must be last)
  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
