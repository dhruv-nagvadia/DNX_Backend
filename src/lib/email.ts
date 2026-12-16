import nodemailer, { type Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { env } from '@/config';
import { logger } from '@/utils/logger';

const smtpConfigured = () => !!env.SMTP_USER && !!env.SMTP_PASS;

/** True when an SMTP login or a Resend API key is set; otherwise sends are skipped (logged only). */
export function isEmailConfigured(): boolean {
  return smtpConfigured() || !!env.RESEND_API_KEY;
}

let smtp: Transporter | null = null;

function smtpTransport(): Transporter {
  if (!smtp) {
    smtp = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_PORT === 465,
      // Google shows app passwords as "abcd efgh ijkl mnop"; the spaces aren't part of the password.
      auth: { user: env.SMTP_USER?.trim(), pass: env.SMTP_PASS?.replace(/\s+/g, '') },
    });
  }
  return smtp;
}

let client: Resend | null = null;

function resend(): Resend {
  if (!client) client = new Resend(env.RESEND_API_KEY as string);
  return client;
}

/**
 * Sends a transactional email, or logs and no-ops if Resend isn't configured
 * yet. `devPreview` (e.g. the OTP itself) is logged only in this unconfigured
 * case, so you can still exercise the flow end-to-end before signing up for
 * Resend — it's never included in the real email or logged once a key is set.
 * Resolves true only when the email was actually handed to Resend.
 */
export async function sendEmail(
  to: string,
  subject: string,
  html: string,
  devPreview?: string,
): Promise<boolean> {
  if (!isEmailConfigured()) {
    logger.warn(
      '[email] no email provider set (SMTP_USER/SMTP_PASS or RESEND_API_KEY) — skipping send',
      { to, subject, devPreview },
    );
    return false;
  }
  if (smtpConfigured()) {
    try {
      // Gmail ignores a different "from" address and uses the logged-in account, so name it plainly.
      await smtpTransport().sendMail({ from: `Saral <${env.SMTP_USER}>`, to, subject, html });
      return true;
    } catch (err) {
      logger.error('SMTP email send failed', { to, subject, err });
      return false;
    }
  }
  try {
    // The Resend SDK reports a rejected send (unverified domain, bad key, …) in `error` instead of throwing.
    const { error } = await resend().emails.send({ from: env.EMAIL_FROM, to, subject, html });
    if (error) {
      logger.error('Resend email send failed', { to, subject, error });
      return false;
    }
    return true;
  } catch (err) {
    logger.error('Resend email send failed', { to, subject, err });
    return false;
  }
}
