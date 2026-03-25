/**
 * Email Template System
 *
 * Templates are plain objects with subject + body functions.
 * They are completely decoupled from the sending logic.
 * The sender receives a rendered { subject, body } — it doesn't know
 * which template was used or how it was rendered.
 */

export interface RenderedEmail {
  subject: string;
  body: string;
}

export type TemplateName =
  | 'user.invited'
  | 'key.rotated'
  | 'ratelimit.warning';

// ─── Template Definitions ────────────────────────────────────────────────────

interface UserInvitedData {
  tenantName: string;
  inviteeEmail: string;
  inviterEmail: string;
  role: string;
}

interface KeyRotatedData {
  tenantName: string;
  ownerEmail: string;
  keyPrefix: string;
  gracePeriodMinutes: number;
}

interface RateLimitWarningData {
  tenantId: string;
  currentCount: number;
  limit: number;
  threshold: number;
}

type TemplateDataMap = {
  'user.invited': UserInvitedData;
  'key.rotated': KeyRotatedData;
  'ratelimit.warning': RateLimitWarningData;
};

const templates: {
  [K in TemplateName]: (data: TemplateDataMap[K]) => RenderedEmail;
} = {
  'user.invited': (data) => ({
    subject: `You've been invited to join ${data.tenantName} on Velozity`,
    body: `
Hello,

You have been invited to join the organisation "${data.tenantName}" on Velozity Global Solutions as a ${data.role}.

Invited by: ${data.inviterEmail}

Please log in or create your account to accept this invitation.

If you did not expect this invitation, you can safely ignore this email.

— The Velozity Team
    `.trim(),
  }),

  'key.rotated': (data) => ({
    subject: `[Security Notice] API Key Rotated — ${data.tenantName}`,
    body: `
Hello ${data.ownerEmail},

An API key for your organisation "${data.tenantName}" has been rotated.

Key prefix: ${data.keyPrefix}...

Your old key will remain valid for ${data.gracePeriodMinutes} minutes to allow graceful transition. After that, it will be permanently invalidated.

If you did not initiate this rotation, please contact support immediately.

— The Velozity Security Team
    `.trim(),
  }),

  'ratelimit.warning': (data) => ({
    subject: `[Rate Limit Warning] Approaching request limit — Tenant ${data.tenantId.slice(0, 8)}`,
    body: `
Hello,

Your organisation is approaching its global rate limit.

Current usage:  ${data.currentCount} / ${data.limit} requests per minute
Threshold:      ${data.threshold}%

If you continue at this rate, requests will begin to be rejected with HTTP 429.

Consider optimising your API usage or contact support to discuss higher limits.

— The Velozity Platform Team
    `.trim(),
  }),
};

/**
 * Render a named template with its corresponding data.
 * Returns { subject, body }.
 */
export function renderTemplate<T extends TemplateName>(
  name: T,
  data: TemplateDataMap[T]
): RenderedEmail {
  const templateFn = templates[name] as (data: TemplateDataMap[T]) => RenderedEmail;
  if (!templateFn) {
    throw new Error(`Unknown email template: ${name}`);
  }
  return templateFn(data);
}
