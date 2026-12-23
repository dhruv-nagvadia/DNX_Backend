import rateLimit from 'express-rate-limit';
import { isDev } from '@/config';

// Rate limiting exists to slow down real attackers in production — during
// local development, repeated testing of login/register/reset flows easily
// exceeds these limits within minutes and isn't a security concern, so both
// limiters no-op entirely when running in dev.
const skipInDev = () => isDev;

/** Baseline for every API request — generous enough for normal browsing/polling. */
export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many requests. Please slow down and try again shortly.',
  },
  skip: skipInDev,
});

/**
 * Tighter limit for the unauthenticated auth endpoints (login, register,
 * forgot/reset password) — these are the classic brute-force, credential-
 * stuffing and OTP-spam targets, so they get a much lower ceiling than
 * everything else.
 */
export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many attempts. Please try again later.' },
  skip: skipInDev,
});

/**
 * Place search / address lookups on the provider's location map. A provider typing a search sends a
 * few requests, so this is generous per person but stops one address hammering a paid service.
 */
export const placeSearchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many searches. Please wait a moment and try again.' },
  skip: skipInDev,
});

/**
 * Sign-up email codes (send + verify). Each code also has its own attempt cap and a resend
 * cooldown on the server, so this only needs to stop one address spraying many mailboxes.
 */
export const emailCodeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, message: 'Too many attempts. Please try again later.' },
  skip: skipInDev,
});
