import { z } from 'zod';

export const createBookingSchema = z.object({
  body: z
    .object({
    providerId: z.string().min(1),
    // One or several services in a single booking. `serviceId` is the older
    // single-service form — still accepted.
    serviceId: z.string().min(1).optional(),
    serviceIds: z.array(z.string().min(1)).min(1).max(10).optional(),
    startTime: z.string().datetime({ message: 'startTime must be an ISO datetime' }),
    notes: z.string().max(500).optional(),
    paymentMethod: z.enum(['ONLINE', 'CASH', 'PARTIAL']).default('ONLINE'),
    // Optional discount code applied at booking.
    couponCode: z.string().trim().max(24).optional(),
    // Required when the selected service is on-location (Service.travelRequired).
    // Coordinates are optional — a saved address may not have any (best-effort
    // server-side geocoding can fail) — the travel fee then falls back to the
    // flat base fee only, with no per-km component.
    serviceAddress: z
      .object({
        line: z.string().min(1).max(300),
        latitude: z.coerce.number().min(-90).max(90).optional(),
        longitude: z.coerce.number().min(-180).max(180).optional(),
      })
      .optional(),
    })
    .refine((b) => !!b.serviceId || !!b.serviceIds?.length, {
      message: 'Pick at least one service',
      path: ['serviceIds'],
    }),
});

export const rescheduleBookingSchema = z.object({
  body: z.object({
    startTime: z.string().datetime({ message: 'startTime must be an ISO datetime' }),
  }),
});

// The business answers a late-cancellation refund request.
export const decideRefundSchema = z.object({
  body: z.object({
    decision: z.enum(['APPROVE', 'DECLINE']),
    // Optional note shown to the customer when declining.
    reason: z.string().max(500).optional(),
  }),
});

// Provider-driven status changes only (customers use the cancel route).
export const updateBookingStatusSchema = z.object({
  body: z.object({
    status: z.enum(['CONFIRMED', 'IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW']),
    // Optional reason, stored when cancelling/no-showing and shown to the customer.
    reason: z.string().max(500).optional(),
  }),
});
