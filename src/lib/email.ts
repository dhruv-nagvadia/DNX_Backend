// SMTP (Gmail) is switched off: Render's free plan blocks outgoing SMTP, so it can't send there.
// The code is kept below, commented out, in case it is wanted again on a host that allows SMTP.
// import nodemailer, { type Transporter } from 'nodemailer';
import { Resend } from 'resend';
import { env } from '@/config';
import { logger } from '@/utils/logger';

// const smtpConfigured = () => !!env.SMTP_USER && !!env.SMTP_PASS;
const brevoConfigured = () => !!env.BREVO_API_KEY && !!env.BREVO_SENDER_EMAIL;

/** How long to wait on the email provider before giving up, so a stuck connection can't hang a request. */
const SEND_TIMEOUT_MS = 10_000;

/** Which provider sendEmail() will use (name only — never the key), for the startup log. */
export function activeEmailProvider(): 'brevo' | 'resend' | 'none' {
  if (brevoConfigured()) return 'brevo';
  // if (smtpConfigured()) return 'smtp';
  return env.RESEND_API_KEY ? 'resend' : 'none';
}

/** True when Brevo or a Resend API key is set; otherwise sends are skipped (logged only). */
export function isEmailConfigured(): boolean {
  return brevoConfigured() || /* smtpConfigured() || */ !!env.RESEND_API_KEY;
}

// let smtp: Transporter | null = null;
//
// function smtpTransport(): Transporter {
//   if (!smtp) {
//     smtp = nodemailer.createTransport({
//       host: env.SMTP_HOST,
//       port: env.SMTP_PORT,
//       secure: env.SMTP_PORT === 465,
//       // Google shows app passwords as "abcd efgh ijkl mnop"; the spaces aren't part of the password.
//       auth: { user: env.SMTP_USER?.trim(), pass: env.SMTP_PASS?.replace(/\s+/g, '') },
//       // Fail in seconds (not nodemailer's 2 minutes) when the host blocks outgoing SMTP.
//       connectionTimeout: SEND_TIMEOUT_MS,
//       greetingTimeout: SEND_TIMEOUT_MS,
//       socketTimeout: SEND_TIMEOUT_MS * 2,
//     });
//   }
//   return smtp;
// }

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
      '[email] no email provider set (BREVO_API_KEY + BREVO_SENDER_EMAIL, or RESEND_API_KEY) — skipping send',
      { to, subject, devPreview },
    );
    return false;
  }
  if (brevoConfigured()) {
    try {
      // HTTPS (port 443), so it works on hosts that block SMTP. Brevo answers 201 when it accepts the mail.
      const res = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': env.BREVO_API_KEY as string,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          sender: { name: env.BREVO_SENDER_NAME, email: env.BREVO_SENDER_EMAIL },
          to: [{ email: to }],
          subject,
          htmlContent: html,
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      if (!res.ok) {
        logger.error('Brevo email send failed', { to, subject, status: res.status, body: await res.text() });
        return false;
      }
      const sent = (await res.json().catch(() => ({}))) as { messageId?: string };
      logger.info('Brevo email accepted', { to, subject, messageId: sent.messageId });
      return true;
    } catch (err) {
      logger.error('Brevo email send failed', { to, subject, err });
      return false;
    }
  }
  // if (smtpConfigured()) {
  //   try {
  //     // Gmail ignores a different "from" address and uses the logged-in account, so name it plainly.
  //     await smtpTransport().sendMail({ from: `Saral <${env.SMTP_USER}>`, to, subject, html });
  //     return true;
  //   } catch (err) {
  //     logger.error('SMTP email send failed', { to, subject, err });
  //     return false;
  //   }
  // }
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
