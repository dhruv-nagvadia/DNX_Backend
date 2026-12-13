import { z } from 'zod';

const reason = z.string().trim().max(300).optional();

export const blockReasonSchema = z.object({
  body: z.object({ reason }),
});

export const disableCodSchema = z.object({
  body: z.object({ reason }),
});

// Rejecting needs a reason: it's what the owner reads to fix their business and resubmit.
export const rejectBusinessSchema = z.object({
  body: z.object({ reason: z.string().trim().min(5, 'Tell the owner what to fix (at least 5 characters)').max(300) }),
});
