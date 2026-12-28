import dotenv from 'dotenv';
import path from 'path';
import { z } from 'zod';

// Which of .env.development / .env.staging / .env.production to load — set by
// whichever npm script starts the process (see package.json). Defaults to
// development so plain `ts-node-dev` / one-off scripts still work untouched.
const APP_ENV = process.env.NODE_ENV || 'development';
dotenv.config({ path: path.resolve(process.cwd(), `.env.${APP_ENV}`) });

/**
 * Single source of truth for environment variables.
 * The app fails fast at boot if anything required is missing or malformed,
 * so we never ship a half-configured server.
 */
const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'staging', 'production']).default('development'),
  PORT: z.coerce.number().default(4000),
  CORS_ORIGINS: z
    .string()
    .default('http://localhost:5173')
    .transform((v) => v.split(',').map((s) => s.trim())),

  DATABASE_URL: z.string().url(),

  JWT_ACCESS_SECRET: z.string().min(10),
  JWT_REFRESH_SECRET: z.string().min(10),
  JWT_ACCESS_EXPIRES_IN: z.string().default('15m'),
  JWT_REFRESH_EXPIRES_IN: z.string().default('30d'),

  // Razorpay (optional). Without these the app runs payments in test/simulation
  // mode so the full flow is still exercisable; add real keys to go live.
  RAZORPAY_KEY_ID: z.string().optional(),
  RAZORPAY_KEY_SECRET: z.string().optional(),
  RAZORPAY_WEBHOOK_SECRET: z.string().optional(),

  // Email (Resend), for password-reset codes. Without a key, sends are
  // skipped with a console warning instead of failing — lets the app run
  // before you've signed up for Resend and added a real key.
  RESEND_API_KEY: z.string().optional(),
  EMAIL_FROM: z.string().default('Saral <onboarding@resend.dev>'),
  // Optional: send mail through an SMTP account (e.g. a Gmail address + app password) instead of
  // Resend. Lets codes reach any recipient before you own a domain. When both are set, SMTP wins.
  SMTP_HOST: z.string().default('smtp.gmail.com'),
  SMTP_PORT: z.coerce.number().default(465),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  // Optional: send mail through Brevo's HTTPS API. Unlike SMTP it is not blocked on Render's free plan,
  // and it can deliver to any address from one verified sender (no domain needed). When set it wins
  // over SMTP and Resend.
  BREVO_API_KEY: z.string().optional(),
  BREVO_SENDER_EMAIL: z.string().optional(),
  BREVO_SENDER_NAME: z.string().default('Saral'),
  // Google Maps Platform key for the server-side place search + address lookup (Places API (New)
  // and Geocoding API only). Without it, location search falls back to free OpenStreetMap data.
  GOOGLE_MAPS_SERVER_KEY: z.string().optional(),
  // Sign-up needs a code emailed to the address before the account is created.
  // Set to "off" only where email isn't set up yet (it then lets sign-up through
  // unverified); with a Resend key in place, leave it on.
  EMAIL_VERIFICATION: z.enum(['on', 'off']).default('on'),

  // Push notifications (Firebase Cloud Messaging). Either the service-account
  // JSON base64-encoded (handy for hosted env vars) or a path to the JSON file.
  // Without either, push is a silent no-op — in-app notifications still work.
  FIREBASE_SERVICE_ACCOUNT_BASE64: z.string().optional(),
  FIREBASE_SERVICE_ACCOUNT_PATH: z.string().optional(),

  // In-process scheduler (appointment reminders, auto-expiring unconfirmed
  // bookings, personal reminders). Set to "false" on all but one instance if
  // the API is ever scaled horizontally, so jobs don't run twice.
  SCHEDULER_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  // eslint-disable-next-line no-console
  console.error('❌ Invalid environment variables:', parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = parsed.data;
export const isProd = env.NODE_ENV === 'production';
export const isDev = env.NODE_ENV === 'development';
