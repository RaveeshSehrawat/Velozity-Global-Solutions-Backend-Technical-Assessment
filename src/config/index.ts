import dotenv from 'dotenv';
dotenv.config();

function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) throw new Error(`Missing required environment variable: ${key}`);
  return value;
}

export const config = {
  nodeEnv: process.env.NODE_ENV ?? 'development',
  port: parseInt(process.env.PORT ?? '3000', 10),
  databaseUrl: requireEnv('DATABASE_URL'),
  redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
  internalApiKey: requireEnv('INTERNAL_API_KEY'),
  email: {
    host: process.env.SMTP_HOST ?? '',
    port: parseInt(process.env.SMTP_PORT ?? '587', 10),
    user: process.env.SMTP_USER ?? '',
    pass: process.env.SMTP_PASS ?? '',
    from: process.env.EMAIL_FROM ?? 'noreply@velozity.dev',
  },
  rateLimit: {
    global: { limit: 1000, windowMs: 60_000 },
    burst: { limit: 50, windowMs: 5_000 },
    warningThreshold: 0.8, // 80%
    warningCooldownMs: 3_600_000, // 1 hour
  },
  apiKey: {
    rotationGracePeriodMs: 15 * 60 * 1000, // 15 minutes
  },
} as const;
