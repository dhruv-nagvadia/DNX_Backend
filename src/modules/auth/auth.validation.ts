import { z } from 'zod';

// A mobile number is exactly 10 digits (no country code, spaces or symbols).
const phoneSchema = z
  .string()
  .trim()
  .regex(/^\d{10}$/, 'Enter a valid 10-digit mobile number');

// Trimmed first, so a name made only of spaces counts as empty; and it needs at least one
// letter, so a name of only digits or symbols (e.g. "1234567890") is rejected.
const fullNameSchema = z
  .string()
  .trim()
  .min(2, 'Enter your full name')
  // Very long names break invoices, emails and profile headers.
  .max(80, 'Name is too long — use 80 characters or fewer')
  .refine((v) => /\p{L}/u.test(v), 'Enter a valid name — it must include letters');

export const registerSchema = z.object({
  body: z.object({
    email: z.string().email(),
    password: z.string().min(8, 'Password must be at least 8 characters'),
    fullName: fullNameSchema,
    phone: phoneSchema.optional(),
    // Captured once at signup (typed PIN or GPS) — a fallback location for
    // Home-screen content before the customer sets one explicitly.
    postalCode: z.string().min(1).optional(),
    city: z.string().min(1).optional(),
    state: z.string().min(1).optional(),
    emailToken: z.string().min(1).optional(),
    // Role is decided by the route (customer vs provider), not the client.
  }),
});

export const sendEmailCodeSchema = z.object({
  body: z.object({
    email: z.string().email(),
    // Checked up front so a taken number is reported before the person spends time on the email step.
    phone: phoneSchema.optional(),
  }),
});

export const verifyEmailCodeSchema = z.object({
  body: z.object({
    email: z.string().email(),
    code: z
      .string()
      .trim()
      .regex(/^\d{6}$/, 'Enter the 6-digit code'),
  }),
});

export const loginSchema = z.object({
  body: z.object({
    email: z.string().email(),
    password: z.string().min(1),
  }),
});

export const refreshSchema = z.object({
  body: z.object({
    refreshToken: z.string().min(1),
  }),
});

export const updateMeSchema = z.object({
  body: z.object({
    fullName: fullNameSchema.optional(),
    phone: phoneSchema.optional(),
    email: z.string().email().optional(),
    postalCode: z.string().min(1).optional(),
    city: z.string().min(1).optional(),
    state: z.string().min(1).optional(),
    avatarUrl: z.string().url().optional(),
  }),
});

export const changePasswordSchema = z.object({
  body: z.object({
    currentPassword: z.string().min(1),
    newPassword: z.string().min(8, 'Password must be at least 8 characters'),
  }),
});

export const requestPasswordResetSchema = z.object({
  body: z.object({
    email: z.string().email(),
  }),
});

export const resetPasswordSchema = z.object({
  body: z.object({
    email: z.string().email(),
    otp: z.string().length(6, 'Enter the 6-digit code'),
    newPassword: z.string().min(8, 'Password must be at least 8 characters'),
  }),
});

export const deleteAccountSchema = z.object({
  body: z.object({
    password: z.string().min(1),
  }),
});
