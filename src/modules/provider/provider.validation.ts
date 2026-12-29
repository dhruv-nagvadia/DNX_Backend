import { z } from 'zod';

// The business phone is an Indian mobile number: 10 digits, starting 6-9 (the +91 is implicit).
const businessPhoneSchema = z
  .string()
  .trim()
  .regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit Indian mobile number starting with 6-9.');

export const createProviderSchema = z.object({
  body: z.object({
    businessName: z.string().min(2),
    categoryId: z.string().min(1),
    subcategoryId: z.string().min(1).optional(),
    // SERVICES-ONLY: providers can't create/switch to STORE businesses for launch — uncomment the line below and remove the next line to re-enable.
    // type: z.enum(['SERVICE', 'STORE']).optional(),
    type: z.enum(['SERVICE']).optional(),
    phone: businessPhoneSchema,
    email: z.string().email().optional(),
    description: z.string().max(2000).optional(),
    addressLine: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    postalCode: z.string().optional(),
    latitude: z.coerce.number().optional(),
    longitude: z.coerce.number().optional(),
    depositPercent: z.coerce.number().int().min(0).max(100).optional(),
    codEnabled: z.boolean().optional(),
    partialPayEnabled: z.boolean().optional(),
  }),
});

export const listProviderSchema = z.object({
  query: z.object({
    categorySlug: z.string().optional(),
    subcategorySlug: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    postalCode: z.string().optional(),
    search: z.string().optional(),
    // Filter by business kind: services (appointments) or stores (products).
    type: z.enum(['SERVICE', 'STORE']).optional(),
    // Only businesses rated at least this (0–5).
    minRating: z.coerce.number().min(0).max(5).optional(),
    // Only businesses open right now.
    openNow: z.coerce.boolean().optional(),
    // Result ordering.
    sort: z.enum(['rating', 'reviews', 'newest', 'nearest']).optional(),
    // Customer's coordinates, for 'nearest'.
    lat: z.coerce.number().min(-90).max(90).optional(),
    lng: z.coerce.number().min(-180).max(180).optional(),
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
  }),
});

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const dayHourSchema = z
  .object({
    dayOfWeek: z.coerce.number().int().min(0).max(6),
    isOpen: z.boolean(),
    openTime: z.string().regex(TIME_RE, 'Time must be HH:MM'),
    closeTime: z.string().regex(TIME_RE, 'Time must be HH:MM'),
    // Both set together or neither — a break with only one edge is meaningless.
    breakStart: z.string().regex(TIME_RE, 'Time must be HH:MM').nullish(),
    breakEnd: z.string().regex(TIME_RE, 'Time must be HH:MM').nullish(),
  })
  .refine((h) => !!h.breakStart === !!h.breakEnd, {
    message: 'Set both a break start and end time, or neither',
    path: ['breakEnd'],
  })
  .refine((h) => !h.breakStart || !h.breakEnd || h.breakStart < h.breakEnd, {
    message: 'Break start must be before break end',
    path: ['breakEnd'],
  })
  .refine((h) => !h.breakStart || !h.breakEnd || (h.breakStart >= h.openTime && h.breakEnd <= h.closeTime), {
    message: 'Break must fall within the open hours',
    path: ['breakStart'],
  });

export const setHoursSchema = z.object({
  body: z.object({
    hours: z.array(dayHourSchema).max(7),
  }),
});

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const setDateHourSchema = z.object({
  body: z.object({
    date: z.string().regex(DATE_RE, 'Date must be YYYY-MM-DD'),
    isOpen: z.boolean(),
    openTime: z.string().regex(TIME_RE, 'Time must be HH:MM'),
    closeTime: z.string().regex(TIME_RE, 'Time must be HH:MM'),
  }),
});

// Replace the whole gallery in the given order (first = cover). Used for
// reordering / setting a cover / removing photos.
export const setImagesSchema = z.object({
  body: z.object({
    images: z.array(z.string().min(1)).max(12),
  }),
});

// All fields optional — only the provided ones are updated.
export const updateProviderSchema = z.object({
  body: z.object({
    businessName: z.string().min(2).optional(),
    categoryId: z.string().min(1).optional(),
    subcategoryId: z.string().min(1).optional(),
    // SERVICES-ONLY: providers can't create/switch to STORE businesses for launch — uncomment the line below and remove the next line to re-enable.
    // type: z.enum(['SERVICE', 'STORE']).optional(),
    type: z.enum(['SERVICE']).optional(),
    phone: businessPhoneSchema.optional(),
    email: z.string().email().optional(),
    description: z.string().max(2000).optional(),
    addressLine: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    postalCode: z.string().optional(),
    latitude: z.coerce.number().optional(),
    longitude: z.coerce.number().optional(),
    depositPercent: z.coerce.number().int().min(0).max(100).optional(),
    codEnabled: z.boolean().optional(),
    partialPayEnabled: z.boolean().optional(),
  }),
});
