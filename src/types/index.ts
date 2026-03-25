import { Tenant, User, ApiKey, Role } from '@prisma/client';
import { Request } from 'express';

// Augment Express Request with resolved tenant context
declare global {
  namespace Express {
    interface Request {
      tenant?: Tenant;
      currentUser?: User;
      apiKey?: ApiKey;
    }
  }
}

export type AuthenticatedRequest = Request & {
  tenant: Tenant;
  currentUser: User;
  apiKey: ApiKey;
};

export interface ApiError {
  code: string;
  message: string;
  details?: unknown;
}

export interface ApiResponse<T = unknown> {
  data?: T;
  error?: ApiError;
}

export interface RateLimitResult {
  allowed: boolean;
  tier: 'global' | 'endpoint' | 'burst';
  limit: number;
  current: number;
  resetInSeconds: number;
  remaining: number;
}

export interface PaginationCursor {
  after?: string;
  limit?: number;
}

export interface AuditLogFilter {
  userId?: string;
  action?: string;
  resourceType?: string;
  from?: Date;
  to?: Date;
  after?: string;
  limit?: number;
}

export { Role };
