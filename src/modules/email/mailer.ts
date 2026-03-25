import nodemailer, { Transporter } from 'nodemailer';
import { config } from '../../config';
import { logger } from '../../utils/logger';
import { RenderedEmail } from './templates';

let transporter: Transporter | null = null;
let testAccountEmail: string | null = null;

/**
 * Initialize nodemailer transporter.
 * If SMTP_HOST is not configured, creates an Ethereal test account automatically.
 * Ethereal is a fake SMTP service that captures emails — preview URLs are logged.
 */
export async function initMailer(): Promise<void> {
  if (config.email.host) {
    transporter = nodemailer.createTransport({
      host: config.email.host,
      port: config.email.port,
      auth: {
        user: config.email.user,
        pass: config.email.pass,
      },
    });
    logger.info('Mailer initialized with configured SMTP');
  } else {
    // Auto-create Ethereal test account
    const testAccount = await nodemailer.createTestAccount();
    testAccountEmail = testAccount.user;

    transporter = nodemailer.createTransport({
      host: 'smtp.ethereal.email',
      port: 587,
      secure: false,
      auth: {
        user: testAccount.user,
        pass: testAccount.pass,
      },
    });

    logger.info('Mailer initialized with Ethereal test account', {
      user: testAccount.user,
      pass: testAccount.pass,
      previewUrl: 'https://ethereal.email',
    });
  }
}

export interface SendEmailResult {
  success: boolean;
  previewUrl?: string;
  messageId?: string;
  error?: string;
}

/**
 * Send a rendered email. Returns result with preview URL for Ethereal.
 */
export async function sendEmail(
  to: string,
  email: RenderedEmail
): Promise<SendEmailResult> {
  if (!transporter) {
    await initMailer();
  }

  try {
    const info = await transporter!.sendMail({
      from: config.email.from,
      to,
      subject: email.subject,
      text: email.body,
    });

    const previewUrl = nodemailer.getTestMessageUrl(info) || undefined;

    if (previewUrl) {
      logger.info('Email sent (test mode)', { to, subject: email.subject, previewUrl });
    } else {
      logger.info('Email sent', { to, subject: email.subject, messageId: info.messageId });
    }

    return {
      success: true,
      previewUrl: typeof previewUrl === 'string' ? previewUrl : undefined,
      messageId: info.messageId,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    logger.error('Email send failed', { to, error: message });
    return { success: false, error: message };
  }
}
