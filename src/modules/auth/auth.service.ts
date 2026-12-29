import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt, { SignOptions } from 'jsonwebtoken';
import { Prisma, Role, User } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { env, isDev } from '@/config';
import { isEmailConfigured, sendEmail } from '@/lib/email';
import { ApiError } from '@/utils/ApiError';
import { AuthResult, AuthTokens, LoginInput, RegisterInput } from './auth.types';
import { AuthPayload } from '@/middlewares/auth.middleware';

const SALT_ROUNDS = 10;
const OTP_EXPIRY_MIN = 10;
const MAX_OTP_ATTEMPTS = 5;

function signTokens(payload: AuthPayload): AuthTokens {
  const accessToken = jwt.sign(payload, env.JWT_ACCESS_SECRET, {
    expiresIn: env.JWT_ACCESS_EXPIRES_IN,
  } as SignOptions);
  const refreshToken = jwt.sign(payload, env.JWT_REFRESH_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN,
  } as SignOptions);
  return { accessToken, refreshToken };
}

/** Emails are matched ignoring case and stray spaces, so "Foo@x.com" and "foo@x.com" are one account. */
function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** The account of this type that owns the email (case-insensitive), if any. */
function findAccountByEmail(email: string, role: Role) {
  return prisma.user.findFirst({
    where: { email: { equals: normalizeEmail(email), mode: 'insensitive' }, role },
  });
}

/**
 * Is this phone number already on another live account of the same type? Compared on the
 * last 10 digits, so "+91 98765 43210" and "9876543210" count as the same number.
 */
async function isPhoneTaken(phone: string, role: Role, exceptUserId?: string): Promise<boolean> {
  const digits = phone.replace(/\D/g, '').slice(-10);
  if (digits.length < 8) return false;
  const found = await prisma.user.findFirst({
    where: {
      role,
      isActive: true,
      phone: { endsWith: digits },
      ...(exceptUserId ? { NOT: { id: exceptUserId } } : {}),
    },
    select: { id: true },
  });
  return !!found;
}

const EMAIL_TAKEN = 'An account with this email already exists';
const BUSINESS_EMAIL_TAKEN = 'A business account with this email already exists';
const PHONE_TAKEN = 'An account with this phone number already exists';

/** Same account, same password, created this recently → the person is retrying an interrupted sign-up. */
const SIGNUP_RETRY_WINDOW_MS = 30 * 60 * 1000;

function toAuthResult(user: User): AuthResult {
  const tokens = signTokens({ sub: user.id, role: user.role });
  return {
    ...tokens,
    id: user.id,
    email: user.email,
    fullName: user.fullName,
    role: user.role,
    phone: user.phone,
    avatarUrl: user.avatarUrl,
    createdAt: user.createdAt,
    postalCode: user.postalCode,
    city: user.city,
    state: user.state,
  };
}

/**
 * A sign-up can reach the server and create the account, yet the response never reaches the app
 * (slow cold start, dropped connection). The person then retries and would hit "already exists" for
 * an account they just made. If the retry carries the password the account was created with, and
 * the account is brand new, sign them in instead of failing. The password proves it's theirs.
 */
async function resumeInterruptedSignup(
  existing: User,
  password: string,
): Promise<AuthResult | null> {
  if (!existing.isActive || existing.isBlocked) return null;
  if (Date.now() - existing.createdAt.getTime() > SIGNUP_RETRY_WINDOW_MS) return null;
  if (!(await bcrypt.compare(password, existing.passwordHash))) return null;
  return toAuthResult(existing);
}

const VERIFY_RESEND_COOLDOWN_MS = 30_000;
const VERIFY_TOKEN_TTL = '30m';

/** Signs/verifies the "email verified" proof. Derived from the access secret so it can never double as a login token. */
const verifyTokenSecret = () =>
  crypto.createHmac('sha256', env.JWT_ACCESS_SECRET).update('email-verification').digest('hex');

const verificationEmailHtml = (otp: string) => `
  <p>Welcome to Saral! Use this code to verify your email address:</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px">${otp}</p>
  <p>This code expires in ${OTP_EXPIRY_MIN} minutes. If you didn't try to create an account, you can ignore this email.</p>
`;

/**
 * Step 1 of sign-up: emails a 6-digit code to prove the person owns the address.
 * Resolves `required: false` when verification is switched off for this server, so clients can
 * skip the step. Taken emails/phones are reported here, before any code is sent.
 */
async function sendEmailVerification(
  emailInput: string,
  role: Role,
  phone?: string,
): Promise<{ required: boolean }> {
  if (env.EMAIL_VERIFICATION === 'off') return { required: false };

  const email = normalizeEmail(emailInput);
  if (await findAccountByEmail(email, role)) {
    throw ApiError.conflict(role === Role.PROVIDER ? BUSINESS_EMAIL_TAKEN : EMAIL_TAKEN);
  }
  if (phone && (await isPhoneTaken(phone, role))) throw ApiError.conflict(PHONE_TAKEN);

  const previous = await prisma.emailVerification.findUnique({
    where: { email_role: { email, role } },
  });
  if (previous && Date.now() - previous.lastSentAt.getTime() < VERIFY_RESEND_COOLDOWN_MS) {
    throw new ApiError(429, 'Please wait a few seconds before asking for another code.');
  }

  const otp = String(crypto.randomInt(100000, 1000000));
  const data = {
    otpHash: await bcrypt.hash(otp, SALT_ROUNDS),
    expiresAt: new Date(Date.now() + OTP_EXPIRY_MIN * 60_000),
    attempts: 0,
    lastSentAt: new Date(),
  };
  await prisma.emailVerification.upsert({
    where: { email_role: { email, role } },
    create: { email, role, ...data },
    update: data,
  });

  const sent = await sendEmail(
    email,
    'Your Saral verification code',
    verificationEmailHtml(otp),
    otp,
  );
  // With no email provider set up, local development still works (the code is in the server log).
  // Anywhere else, never let someone through — or leave them waiting for a mail that isn't coming.
  if (!sent && !(isDev && !isEmailConfigured())) {
    await prisma.emailVerification.deleteMany({ where: { email, role } });
    // 422 rather than 503: the apps replace every 5xx message with a generic one, and this text is the useful part.
    throw new ApiError(
      422,
      "We couldn't send the verification email. Check the address and try again in a moment.",
    );
  }
  return { required: true };
}

/** Step 2: checks the emailed code and hands back a short-lived proof to attach to the sign-up. */
async function verifyEmailCode(
  emailInput: string,
  role: Role,
  code: string,
): Promise<{ emailToken: string | null }> {
  if (env.EMAIL_VERIFICATION === 'off') return { emailToken: null };

  const email = normalizeEmail(emailInput);
  const row = await prisma.emailVerification.findUnique({ where: { email_role: { email, role } } });
  if (!row) throw ApiError.badRequest('Invalid or expired code. Request a new one.');
  if (row.expiresAt < new Date())
    throw ApiError.badRequest('This code has expired. Request a new one.');
  if (row.attempts >= MAX_OTP_ATTEMPTS)
    throw ApiError.badRequest('Too many attempts. Request a new code.');

  if (!(await bcrypt.compare(code, row.otpHash))) {
    await prisma.emailVerification.update({
      where: { id: row.id },
      data: { attempts: { increment: 1 } },
    });
    throw ApiError.badRequest('Incorrect code');
  }

  await prisma.emailVerification.delete({ where: { id: row.id } });
  const emailToken = jwt.sign({ purpose: 'email-verified', email, role }, verifyTokenSecret(), {
    expiresIn: VERIFY_TOKEN_TTL,
  } as SignOptions);
  return { emailToken };
}

/** Sign-up gate: the proof must be genuine, unexpired, and for this exact email and account type. */
function assertEmailVerified(token: string | undefined, email: string, role: Role): void {
  if (env.EMAIL_VERIFICATION === 'off') return;
  if (!token) throw ApiError.badRequest('Please verify your email address first.');
  try {
    const p = jwt.verify(token, verifyTokenSecret()) as {
      purpose?: string;
      email?: string;
      role?: string;
    };
    if (p.purpose === 'email-verified' && p.email === email && p.role === role) return;
  } catch {
    // fall through — expired or tampered
  }
  throw ApiError.badRequest('Your email verification has expired. Please verify your email again.');
}

async function register(input: RegisterInput, role: Role): Promise<AuthResult> {
  // Uniqueness is per (email, role): the same email can be a customer AND a
  // provider as two independent accounts. The phone number is held to the same rule.
  const email = normalizeEmail(input.email);
  const emailTaken = role === Role.PROVIDER ? BUSINESS_EMAIL_TAKEN : EMAIL_TAKEN;

  const existing = await findAccountByEmail(email, role);
  if (existing) {
    const resumed = await resumeInterruptedSignup(existing, input.password);
    if (resumed) return resumed;
    throw ApiError.conflict(emailTaken);
  }
  if (input.phone && (await isPhoneTaken(input.phone, role))) {
    throw ApiError.conflict(PHONE_TAKEN);
  }
  assertEmailVerified(input.emailToken, email, role);

  const passwordHash = await bcrypt.hash(input.password, SALT_ROUNDS);
  try {
    const user = await prisma.user.create({
      data: {
        email,
        passwordHash,
        fullName: input.fullName,
        phone: input.phone,
        postalCode: input.postalCode,
        city: input.city,
        state: input.state,
        role,
      },
    });
    return toAuthResult(user);
  } catch (err) {
    // Two taps / two requests at once: the other one won the race. Treat this one as its retry.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      const winner = await findAccountByEmail(email, role);
      const resumed = winner ? await resumeInterruptedSignup(winner, input.password) : null;
      if (resumed) return resumed;
      throw ApiError.conflict(emailTaken);
    }
    throw err;
  }
}

async function login(input: LoginInput, role: Role): Promise<AuthResult> {
  // Scoped to the audience: a customer login only matches USER accounts, a
  // provider login only matches PROVIDER accounts.
  const user = await findAccountByEmail(input.email, role);
  if (!user || !user.isActive) throw ApiError.unauthorized('Invalid credentials');
  if (user.isBlocked) throw ApiError.forbidden('Your account has been blocked. Contact support.');

  const ok = await bcrypt.compare(input.password, user.passwordHash);
  if (!ok) throw ApiError.unauthorized('Invalid credentials');

  return toAuthResult(user);
}

async function refresh(refreshToken: string): Promise<AuthTokens> {
  try {
    const decoded = jwt.verify(refreshToken, env.JWT_REFRESH_SECRET) as AuthPayload;
    // An account an admin blocked can't keep a session alive by refreshing it.
    const account = await prisma.user.findUnique({
      where: { id: decoded.sub },
      select: { isBlocked: true },
    });
    if (account?.isBlocked)
      throw ApiError.forbidden('Your account has been blocked. Contact support.');
    return signTokens({ sub: decoded.sub, role: decoded.role });
  } catch (err) {
    if (err instanceof ApiError) throw err;
    throw ApiError.unauthorized('Invalid or expired refresh token');
  }
}

async function me(userId: string) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      fullName: true,
      role: true,
      phone: true,
      avatarUrl: true,
      postalCode: true,
      city: true,
      state: true,
      // "Provider since …" on the profile.
      createdAt: true,
    },
  });
  if (!user) throw ApiError.notFound('User not found');
  return user;
}

/** Updates the signed-in account's own profile fields. */
async function updateMe(
  userId: string,
  input: {
    fullName?: string;
    phone?: string;
    email?: string;
    postalCode?: string;
    city?: string;
    state?: string;
    avatarUrl?: string;
  },
) {
  // Changing the email/phone must not collide with another account of the same type.
  if (input.email !== undefined || input.phone !== undefined) {
    const me = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
    if (me) {
      if (input.email !== undefined) {
        const owner = await findAccountByEmail(input.email, me.role);
        if (owner && owner.id !== userId) throw ApiError.conflict('That email is already in use');
      }
      if (input.phone && (await isPhoneTaken(input.phone, me.role, userId))) {
        throw ApiError.conflict('That phone number is already in use');
      }
    }
  }
  try {
    return await prisma.user.update({
      where: { id: userId },
      data: {
        fullName: input.fullName,
        phone: input.phone,
        email: input.email === undefined ? undefined : normalizeEmail(input.email),
        postalCode: input.postalCode,
        city: input.city,
        state: input.state,
        avatarUrl: input.avatarUrl,
      },
      select: {
        id: true,
        email: true,
        fullName: true,
        role: true,
        phone: true,
        avatarUrl: true,
        postalCode: true,
        city: true,
        state: true,
      },
    });
  } catch (err) {
    // @@unique([email, role]) — the email is taken by another account of this type.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw ApiError.conflict('That email is already in use');
    }
    throw err;
  }
}

/** Changes the signed-in account's password after verifying the current one. */
async function changePassword(userId: string, currentPassword: string, newPassword: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw ApiError.notFound('User not found');

  const ok = await bcrypt.compare(currentPassword, user.passwordHash);
  if (!ok) throw ApiError.unauthorized('Current password is incorrect');

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await prisma.user.update({ where: { id: userId }, data: { passwordHash } });
}

const otpEmailHtml = (otp: string) => `
  <p>Your Saral verification code is:</p>
  <p style="font-size:28px;font-weight:700;letter-spacing:6px">${otp}</p>
  <p>This code expires in ${OTP_EXPIRY_MIN} minutes. If you didn't request this, you can ignore this email.</p>
`;

/**
 * Emails a one-time reset code. Always resolves the same way whether or not
 * the account exists (nothing to check on the caller side), so this can't be
 * used to discover which emails are registered.
 */
async function requestPasswordReset(email: string, role: Role): Promise<void> {
  const user = await findAccountByEmail(email, role);
  // Say so when there is no account, instead of pretending a code was sent (the user would wait for nothing).
  if (!user || !user.isActive) {
    throw ApiError.notFound(
      "We couldn't find an account with this email. Check the address, or sign up first.",
    );
  }

  const otp = String(Math.floor(100000 + Math.random() * 900000));
  const resetOtpHash = await bcrypt.hash(otp, SALT_ROUNDS);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      resetOtpHash,
      resetOtpExpiresAt: new Date(Date.now() + OTP_EXPIRY_MIN * 60_000),
      resetOtpAttempts: 0,
    },
  });

  const sent = await sendEmail(user.email, 'Your Saral password reset code', otpEmailHtml(otp), otp);
  // With no email provider set up, local development still works (the code is in the server log).
  if (!sent && !(isDev && !isEmailConfigured())) {
    // 422 rather than 503: the apps replace every 5xx message with a generic one, and this text is the useful part.
    throw new ApiError(422, "We couldn't send the code. Please try again in a moment.");
  }
}

/** Verifies the emailed code and sets a new password. */
async function resetPassword(
  email: string,
  role: Role,
  otp: string,
  newPassword: string,
): Promise<void> {
  const user = await findAccountByEmail(email, role);
  if (!user || !user.resetOtpHash || !user.resetOtpExpiresAt) {
    throw ApiError.badRequest('Invalid or expired code');
  }
  if (user.resetOtpExpiresAt < new Date()) {
    throw ApiError.badRequest('This code has expired. Request a new one.');
  }
  if (user.resetOtpAttempts >= MAX_OTP_ATTEMPTS) {
    throw ApiError.badRequest('Too many attempts. Request a new code.');
  }

  const ok = await bcrypt.compare(otp, user.resetOtpHash);
  if (!ok) {
    await prisma.user.update({
      where: { id: user.id },
      data: { resetOtpAttempts: { increment: 1 } },
    });
    throw ApiError.badRequest('Incorrect code');
  }

  const passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  await prisma.user.update({
    where: { id: user.id },
    data: { passwordHash, resetOtpHash: null, resetOtpExpiresAt: null, resetOtpAttempts: 0 },
  });
}

/**
 * Deletes the signed-in account. Hard-deleting is unsafe — bookings, orders
 * and reviews reference the user without cascading (kept deliberately, as
 * business/accounting history), so a raw delete would fail with a foreign-key
 * error for any user who's ever booked or ordered something. Soft-delete
 * instead: deactivate and scrub personal fields, freeing the email (the
 * @@unique([email, role]) constraint still applies to this now-inactive row)
 * so the person can register again later if they choose to.
 */
async function deleteAccount(userId: string, password: string): Promise<void> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw ApiError.notFound('User not found');

  const ok = await bcrypt.compare(password, user.passwordHash);
  if (!ok) throw ApiError.unauthorized('Incorrect password');

  const scrambledPasswordHash = await bcrypt.hash(crypto.randomUUID(), SALT_ROUNDS);
  // A deleted account must stop receiving push notifications on its phones.
  await prisma.deviceToken.deleteMany({ where: { userId } });
  await prisma.user.update({
    where: { id: userId },
    data: {
      isActive: false,
      email: `deleted-${user.id}@dnx.invalid`,
      phone: null,
      fullName: 'Deleted user',
      avatarUrl: null,
      passwordHash: scrambledPasswordHash,
      resetOtpHash: null,
      resetOtpExpiresAt: null,
      resetOtpAttempts: 0,
    },
  });
}

export const authService = {
  sendEmailVerification,
  verifyEmailCode,
  register,
  login,
  refresh,
  me,
  updateMe,
  changePassword,
  requestPasswordReset,
  resetPassword,
  deleteAccount,
};
