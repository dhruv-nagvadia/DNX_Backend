import { BookingStatus, Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/utils/ApiError';
import { refundPayment } from '@/lib/razorpay';
import { FREE_CANCEL_HOURS, REFUND_SHOWS_UP, isFreeCancellation } from '@/utils/refund';
import { haversineKm } from '@/utils/geo';
import { notificationService, formatINR } from '@/modules/notification/notification.service';
import { emailBookingEvent } from '@/modules/notification/bookingEmails';
import { formatDateTimeIST } from '@/modules/notification/emailTemplates';
import { platformCouponService, ResolvedCheckoutCoupon } from '@/modules/platformCoupon/platformCoupon.service';
import { commissionService } from '@/modules/commission/commission.service';
import { visibleToCustomers } from '@/modules/provider/provider.visibility';
import { settledAtFor } from '@/modules/commission/commission.calc';
import { CreateBookingInput } from './booking.types';

// Customer-facing copy for the statuses a provider can move a booking to.
const BOOKING_STATUS_COPY: Partial<Record<BookingStatus, string>> = {
  CONFIRMED: 'Your booking has been confirmed',
  IN_PROGRESS: 'Your service has started',
  COMPLETED: 'Your booking is complete — thank you!',
  CANCELLED: 'Your booking was cancelled',
  NO_SHOW: 'You were marked as a no-show',
};

// What the customer app sees for each booking.
const bookingSelect = {
  id: true,
  status: true,
  startedAt: true,
  startTime: true,
  endTime: true,
  amountMinor: true,
  discountMinor: true,
  couponCode: true,
  amountPaidMinor: true,
  currency: true,
  paymentMethod: true,
  paymentStatus: true,
  cancelReason: true,
  refundRequestStatus: true,
  refundRequestedAt: true,
  refundDecidedAt: true,
  refundDeclineReason: true,
  serviceAddressLine: true,
  travelFeeMinor: true,
  serviceLabel: true,
  items: { select: { id: true, serviceId: true, name: true, priceMinor: true, durationMin: true } },
  service: {
    select: { id: true, name: true, durationMin: true, travelRequired: true, imageUrl: true },
  },
  provider: {
    select: {
      id: true,
      businessName: true,
      images: true,
      phone: true,
      // The customer's own booking — address/coords back Home's "Directions" button.
      addressLine: true,
      city: true,
      latitude: true,
      longitude: true,
      category: { select: { slug: true, name: true } },
    },
  },
  review: { select: { id: true, rating: true } },
} satisfies Prisma.BookingSelect;

// What the provider dashboard sees for each booking.
const providerBookingSelect = {
  id: true,
  status: true,
  startTime: true,
  endTime: true,
  amountMinor: true,
  amountPaidMinor: true,
  currency: true,
  paymentMethod: true,
  paymentStatus: true,
  cancelReason: true,
  refundRequestStatus: true,
  refundRequestedAt: true,
  refundDecidedAt: true,
  refundDeclineReason: true,
  serviceAddressLine: true,
  serviceLat: true,
  serviceLng: true,
  travelFeeMinor: true,
  startedAt: true,
  confirmedAt: true,
  settledAt: true,
  discountMinor: true,
  couponCode: true,
  createdAt: true,
  serviceLabel: true,
  items: { select: { id: true, serviceId: true, name: true, priceMinor: true, durationMin: true } },
  service: { select: { name: true, durationMin: true } },
  user: { select: { fullName: true, phone: true } },
} satisfies Prisma.BookingSelect;

// Provider dashboard across ALL of an owner's businesses — adds the business name.
const ownerBookingSelect = {
  ...providerBookingSelect,
  provider: { select: { id: true, businessName: true } },
} satisfies Prisma.BookingSelect;

/**
 * What the apps display for a booking that covers several services: the name
 * becomes "Haircut + Beard" and the duration the total, so every screen that
 * only knows "the service" (provider dashboard, cards, reminders) stays right.
 * `items` carries the per-service breakdown for screens that want it.
 */
function present<
  T extends {
    serviceLabel: string | null;
    items: { durationMin: number }[];
    service: { name: string; durationMin: number };
  },
>(b: T): T {
  if (!b.serviceLabel || b.items.length < 2) return b;
  return {
    ...b,
    service: {
      ...b.service,
      name: b.serviceLabel,
      durationMin: b.items.reduce((sum, i) => sum + i.durationMin, 0),
    },
  };
}

// Allowed provider-driven status transitions (others are terminal).
const PROVIDER_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  // Start service is optional — a confirmed booking can still be completed directly.
  CONFIRMED: ['IN_PROGRESS', 'COMPLETED', 'CANCELLED', 'NO_SHOW'],
  IN_PROGRESS: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: [],
};

// A no-show forfeits whatever was paid instead of refunding it — this many
// repeat no-shows (on a CASH booking, where there's nothing to forfeit)
// escalates the warning to mention charges/blocking.
const NO_SHOW_WARNING_THRESHOLD = 3;

// How long a slot is held for a customer who is paying online (extended when
// the payment sheet opens). An unpaid hold is released after this.
export const HOLD_MS = 15 * 60 * 1000;
const HOLD_RELEASED_REASON = 'Payment not completed';

/** Where bookings that are really on the books (not a hold awaiting payment) are filtered. */
const NOT_A_HOLD = { unpaidHold: false } as const;

/**
 * Gives a hold's slot back: the booking is cancelled (and stays flagged so it
 * is never listed anywhere) and any coupon it claimed is returned. Only acts
 * on a still-unpaid hold, so a payment landing at the same moment wins.
 */
async function releaseHold(bookingId: string): Promise<boolean> {
  const claimed = await prisma.booking.updateMany({
    where: { id: bookingId, unpaidHold: true, status: 'PENDING', amountPaidMinor: 0 },
    data: { status: 'CANCELLED', cancelReason: HOLD_RELEASED_REASON },
  });
  if (claimed.count === 0) return false;
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: { providerId: true, couponCode: true },
  });
  if (b?.couponCode) {
    const own = await prisma.coupon.updateMany({
      where: { providerId: b.providerId, code: b.couponCode, usedCount: { gt: 0 } },
      data: { usedCount: { decrement: 1 } },
    });
    if (own.count === 0) {
      await prisma.platformCoupon.updateMany({
        where: { code: b.couponCode, usedCount: { gt: 0 } },
        data: { usedCount: { decrement: 1 } },
      });
    }
  }
  return true;
}

/** Releases every hold whose time ran out (optionally just one business's). */
async function releaseExpiredHolds(providerId?: string): Promise<number> {
  const due = await prisma.booking.findMany({
    where: {
      unpaidHold: true,
      status: 'PENDING',
      holdExpiresAt: { lt: new Date() },
      ...(providerId ? { providerId } : {}),
    },
    select: { id: true, userId: true, razorpayOrderId: true },
    take: 200,
  });
  let released = 0;
  for (const h of due) {
    // The customer may have paid and then closed the app before it could tell
    // us — ask the gateway before giving the slot away (a paid hold is finalized).
    if (h.razorpayOrderId) {
      try {
        const { paymentService } = await import('@/modules/payment/payment.service');
        const synced = await paymentService.syncPayment(h.userId, h.id);
        if (synced.paymentStatus === 'PAID' || synced.paymentStatus === 'PARTIAL') continue;
      } catch {
        // Can't verify right now — keep the hold; the next tick tries again.
        continue;
      }
    }
    if (await releaseHold(h.id)) released += 1;
  }
  return released;
}

/** Tells the business (and customer) about a booking that is now really on the books. */
async function announceNewBooking(bookingId: string) {
  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      serviceLabel: true,
      service: { select: { name: true } },
      provider: { select: { userId: true } },
    },
  });
  if (!b) return;
  await notificationService.notify({
    userId: b.provider.userId,
    type: 'BOOKING_PLACED',
    title: 'New booking',
    body: `New booking request for ${b.serviceLabel ?? b.service.name}`,
    entityType: 'BOOKING',
    entityId: b.id,
  });
  emailBookingEvent(b.id, { kind: 'created' });
}

/**
 * Called once an online payment for a held booking is confirmed: the hold
 * becomes a real (pending-confirmation) booking and everyone is told. If the
 * hold had already timed out and the slot was taken meanwhile, the payment is
 * refunded instead.
 */
async function finalizeAfterPayment(bookingId: string): Promise<void> {
  const claimed = await prisma.booking.updateMany({
    where: { id: bookingId, unpaidHold: true },
    data: { unpaidHold: false, holdExpiresAt: null },
  });
  if (claimed.count === 0) return; // not a hold (cash / already finalized)

  const b = await prisma.booking.findUnique({
    where: { id: bookingId },
    select: {
      id: true,
      userId: true,
      providerId: true,
      status: true,
      startTime: true,
      endTime: true,
      amountPaidMinor: true,
      paymentRef: true,
      serviceLabel: true,
      service: { select: { name: true } },
    },
  });
  if (!b) return;
  if (b.status !== 'CANCELLED') {
    await announceNewBooking(b.id);
    return;
  }

  // The hold timed out before the payment arrived — take the slot back if it is still free.
  const overlapping = await prisma.booking.findFirst({
    where: {
      providerId: b.providerId,
      id: { not: b.id },
      status: { not: 'CANCELLED' },
      startTime: { lt: b.endTime },
      endTime: { gt: b.startTime },
    },
    select: { id: true },
  });
  if (!overlapping) {
    try {
      await prisma.booking.update({
        where: { id: b.id },
        data: { status: 'PENDING', cancelReason: null },
      });
      await announceNewBooking(b.id);
      return;
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
    }
  }
  // Slot lost — give the money back.
  const refund = Math.max(0, b.amountPaidMinor);
  const refunded = refund > 0 ? await refundPayment(b.paymentRef, refund) : false;
  await prisma.booking.update({
    where: { id: b.id },
    data: {
      cancelReason: 'Slot no longer available — payment refunded',
      ...(refunded ? { paymentStatus: 'REFUNDED' as const } : {}),
    },
  });
  await notificationService.notify({
    userId: b.userId,
    type: 'BOOKING_STATUS',
    title: 'Booking not confirmed',
    body: `Your payment for ${b.serviceLabel ?? b.service.name} arrived after the slot was released and it was taken by someone else. ${
      refunded ? `${formatINR(refund)} has been refunded ${REFUND_SHOWS_UP}.` : 'Your refund is being processed.'
    }`,
    entityType: 'BOOKING',
    entityId: b.id,
  });
}

/** Books a service slot for the customer. */
async function create(userId: string, input: CreateBookingInput) {
  // A business an admin has blocked (or whose owner is blocked) takes no new bookings.
  const business = await prisma.provider.findFirst({
    where: { id: input.providerId, ...visibleToCustomers },
    select: { codDisabledByAdmin: true },
  });
  if (!business) throw ApiError.badRequest('This business isn’t taking bookings right now.');
  if (input.paymentMethod === 'CASH' && business.codDisabledByAdmin) {
    throw ApiError.badRequest(
      'Cash payment has been turned off for this business — pay online or with a partial deposit instead.',
    );
  }

  // One or several services in a single booking.
  const wantedIds = Array.from(
    new Set(input.serviceIds?.length ? input.serviceIds : input.serviceId ? [input.serviceId] : []),
  );
  if (wantedIds.length === 0) throw ApiError.badRequest('Pick at least one service');
  const found = await prisma.service.findMany({ where: { id: { in: wantedIds } } });
  const services = wantedIds.flatMap((id) => found.filter((s) => s.id === id));
  if (
    services.length !== wantedIds.length ||
    services.some((s) => s.providerId !== input.providerId || !s.isActive)
  ) {
    throw ApiError.badRequest(
      wantedIds.length > 1 ? 'One of those services is not available' : 'That service is not available',
    );
  }
  // The first pick is the booking's primary service (kept on Booking.serviceId).
  const service = services[0];
  const serviceLabel = services.length > 1 ? services.map((s) => s.name).join(' + ') : null;

  const method = input.paymentMethod ?? 'ONLINE';
  if (method === 'CASH') {
    const customer = await prisma.user.findUnique({ where: { id: userId }, select: { codDisabled: true } });
    if (customer?.codDisabled) {
      throw ApiError.badRequest(
        'Cash on Delivery isn’t available for your account — pay online or with a partial deposit instead.',
      );
    }
  }
  if (method === 'PARTIAL') {
    if (services.some((s) => !s.partialPayEnabled)) {
      throw ApiError.badRequest(
        services.length > 1
          ? 'Partial payment isn’t available for one of these services.'
          : 'Partial payment isn’t available for this service.',
      );
    }
    const partialProvider = await prisma.provider.findUnique({
      where: { id: input.providerId },
      select: { partialPayEnabled: true },
    });
    if (!partialProvider?.partialPayEnabled) {
      throw ApiError.badRequest('This business doesn’t accept partial payment.');
    }
  }

  // On-location service — the provider travels to the customer, so we need
  // somewhere to go and a distance-based fee to add to the total.
  let travelFeeMinor = 0;
  let serviceAddressLine: string | null = null;
  let serviceLat: number | null = null;
  let serviceLng: number | null = null;
  const travelServices = services.filter((s) => s.travelRequired);
  if (travelServices.length > 0) {
    if (!input.serviceAddress) {
      throw ApiError.badRequest('Choose an address for this on-location service.');
    }
    const provider = await prisma.provider.findUnique({
      where: { id: input.providerId },
      select: { latitude: true, longitude: true },
    });
    const distanceKm =
      provider?.latitude != null &&
      provider?.longitude != null &&
      input.serviceAddress.latitude != null &&
      input.serviceAddress.longitude != null
        ? haversineKm(
            provider.latitude,
            provider.longitude,
            input.serviceAddress.latitude,
            input.serviceAddress.longitude,
          )
        : 0;
    // One trip covers every on-location service, so charge the highest single fee, not the sum.
    travelFeeMinor = Math.max(
      ...travelServices.map((s) => s.travelBaseFeeMinor + Math.round(s.travelPerKmMinor * distanceKm)),
    );
    serviceAddressLine = input.serviceAddress.line;
    serviceLat = input.serviceAddress.latitude ?? null;
    serviceLng = input.serviceAddress.longitude ?? null;
  }

  const start = new Date(input.startTime);
  if (Number.isNaN(start.getTime())) throw ApiError.badRequest('Invalid start time');
  if (start.getTime() < Date.now()) throw ApiError.badRequest('Pick a time in the future');

  const totalDurationMin = services.reduce((sum, s) => sum + s.durationMin, 0);
  const end = new Date(start.getTime() + totalDurationMin * 60_000);

  // A longer (multi-service) booking can overlap a neighbour even when its start
  // time is free — the unique (provider, startTime) index alone wouldn't catch that.
  // Timed-out holds, and this customer's own earlier unpaid attempt at this
  // business (they went back and tried again), shouldn't block the slot.
  await releaseExpiredHolds(input.providerId);
  const ownHolds = await prisma.booking.findMany({
    where: { userId, providerId: input.providerId, unpaidHold: true, status: 'PENDING' },
    select: { id: true },
  });
  for (const { id } of ownHolds) await releaseHold(id);

  const overlapping = await prisma.booking.findFirst({
    where: {
      providerId: input.providerId,
      status: { not: 'CANCELLED' },
      startTime: { lt: end },
      endTime: { gt: start },
    },
    select: { id: true },
  });
  if (overlapping) throw ApiError.conflict('That slot was just taken. Please pick another time.');

  // Apply a coupon (if any) to the services' price; the discount comes off the total.
  // Checked against this business's own coupons first, then platform-wide ones.
  const subtotal = services.reduce((sum, s) => sum + s.priceMinor, 0);
  let discountMinor = 0;
  let appliedCoupon: ResolvedCheckoutCoupon | null = null;
  if (input.couponCode) {
    appliedCoupon = await platformCouponService.resolveCheckoutCoupon(
      input.providerId,
      input.couponCode,
      {
        subtotalMinor: subtotal,
        serviceId: service.id,
        services: services.map((s) => ({ serviceId: s.id, lineTotalMinor: s.priceMinor })),
        categoryId: service.categoryId,
      },
      'BOOKING',
    );
    discountMinor = appliedCoupon.discountMinor;
  }
  // Travel fee is a separate surcharge, added after the (service-only) discount.
  const total = subtotal - discountMinor + travelFeeMinor;
  const commissionBps = await commissionService.rateBpsFor(input.providerId);
  // Pay-online bookings are only a hidden slot hold until the payment is confirmed.
  const needsPayment = (method === 'ONLINE' || method === 'PARTIAL') && total > 0;

  let booking;
  try {
    booking = await prisma.$transaction(async (tx) => {
      const created = await tx.booking.create({
        data: {
          userId,
          providerId: input.providerId,
          serviceId: service.id,
          serviceLabel,
          items: {
            create: services.map((s) => ({
              serviceId: s.id,
              name: s.name,
              priceMinor: s.priceMinor,
              durationMin: s.durationMin,
            })),
          },
          startTime: start,
          endTime: end,
          status: 'PENDING',
          notes: input.notes,
          amountMinor: total,
          discountMinor,
          couponCode: appliedCoupon?.code ?? null,
          currency: service.currency,
          paymentMethod: method,
          serviceAddressLine,
          serviceLat,
          serviceLng,
          travelFeeMinor,
          // The platform's cut is fixed now, so a later rate change never
          // rewrites what this booking was agreed under.
          commissionBps,
          unpaidHold: needsPayment,
          holdExpiresAt: needsPayment ? new Date(Date.now() + HOLD_MS) : null,
        },
        select: bookingSelect,
      });
      if (appliedCoupon) {
        await platformCouponService.redeem(tx, appliedCoupon);
      }
      return created;
    });
  } catch (err) {
    // @@unique([providerId, startTime]) → someone grabbed this slot first.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw ApiError.conflict('That slot was just taken. Please pick another time.');
    }
    throw err;
  }

  // Cash bookings are on the books straight away; online ones are announced once paid.
  if (!needsPayment) await announceNewBooking(booking.id);

  return present(booking);
}

/** The logged-in customer's bookings (newest first). */
async function listMine(userId: string) {
  const rows = await prisma.booking.findMany({
    where: { userId, ...NOT_A_HOLD },
    orderBy: { startTime: 'desc' },
    select: bookingSelect,
  });
  return rows.map(present);
}

/** Upcoming booked intervals for a provider — used to compute availability. */
async function bookedSlots(providerId: string) {
  await releaseExpiredHolds(providerId);
  return prisma.booking.findMany({
    where: {
      providerId,
      status: { not: 'CANCELLED' },
      endTime: { gte: new Date() },
    },
    orderBy: { startTime: 'asc' },
    select: { startTime: true, endTime: true },
  });
}

/** Bookings for one of a provider's businesses (provider dashboard). */
async function listForProvider(providerId: string) {
  const rows = await prisma.booking.findMany({
    where: { providerId, ...NOT_A_HOLD },
    orderBy: { startTime: 'desc' },
    select: providerBookingSelect,
  });
  return rows.map(present);
}

/** Every booking across all businesses owned by this provider (dashboard). */
async function listForOwner(userId: string) {
  const rows = await prisma.booking.findMany({
    where: { provider: { userId }, ...NOT_A_HOLD },
    orderBy: { startTime: 'desc' },
    select: ownerBookingSelect,
  });
  return rows.map(present);
}

/** Provider changes a booking's status (confirm / complete / cancel). */
async function updateStatus(
  providerId: string,
  bookingId: string,
  status: BookingStatus,
  reason?: string,
) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.providerId !== providerId) throw ApiError.notFound('Booking not found');

  if (!PROVIDER_TRANSITIONS[booking.status].includes(status)) {
    throw ApiError.badRequest(
      `A ${booking.status.toLowerCase()} booking can't be marked ${status.toLowerCase()}.`,
    );
  }
  // A no-show can only be called once the appointment was actually due —
  // stops a provider from forfeiting a customer's money pre-emptively.
  if (status === 'NO_SHOW' && booking.startTime.getTime() > Date.now()) {
    throw ApiError.badRequest('You can only mark a booking no-show after its start time.');
  }

  // Cancelling a paid booking refunds what was paid via Razorpay (a no-op for
  // cash/test-mode payments). A no-show forfeits it instead — no refund.
  const refund =
    status === 'CANCELLED' && booking.paymentStatus !== 'REFUNDED'
      ? Math.max(0, booking.amountPaidMinor)
      : 0;
  const refunded = refund > 0 ? await refundPayment(booking.paymentRef, refund) : false;

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      status,
      // Stored for cancelling and no-showing (an optional provider note).
      cancelReason: status === 'CANCELLED' || status === 'NO_SHOW' ? reason ?? null : undefined,
      ...(status === 'CONFIRMED' ? { confirmedAt: new Date() } : {}),
      ...(status === 'IN_PROGRESS' ? { startedAt: new Date() } : {}),
      settledAt: settledAtFor(status),
      ...(refunded ? { paymentStatus: 'REFUNDED' as const } : {}),
    },
    select: providerBookingSelect,
  });

  // Keep the customer posted on their booking.
  const copy = BOOKING_STATUS_COPY[status];
  if (copy) {
    let body = copy;
    if (status === 'CANCELLED' && refund > 0) {
      body = refunded
        ? `${copy} — ${formatINR(refund)} has been refunded ${REFUND_SHOWS_UP}`
        : `${copy} — your ${formatINR(refund)} refund is still being processed`;
    } else if (status === 'NO_SHOW') {
      if (booking.paymentMethod === 'CASH') {
        // The status update above already landed, so this booking itself is
        // counted here too — the raw count already includes it.
        const totalNoShows = await prisma.booking.count({
          where: { userId: booking.userId, status: 'NO_SHOW' },
        });
        body =
          totalNoShows >= NO_SHOW_WARNING_THRESHOLD
            ? `${copy} — repeated no-shows may lead to charges or your account being blocked.`
            : `${copy} — please show up for your upcoming bookings.`;
      } else if (booking.amountPaidMinor > 0) {
        body = `${copy} — your payment isn't refundable since you didn't show up. Reschedule instead next time to avoid this.`;
      }
    }
    if ((status === 'CANCELLED' || status === 'NO_SHOW') && reason) body += `: ${reason}`;
    await notificationService.notify({
      userId: booking.userId,
      type: 'BOOKING_STATUS',
      title: 'Booking update',
      body,
      entityType: 'BOOKING',
      entityId: bookingId,
    });
  }
  if (status === 'CONFIRMED') emailBookingEvent(bookingId, { kind: 'confirmed' });
  else if (status === 'CANCELLED') {
    emailBookingEvent(bookingId, {
      kind: 'cancelledByProvider',
      note: refundNote(refund, refunded),
    });
  }

  return present(updated);
}

/** Customer-facing refund line for a cancellation email (none when nothing was paid). */
function refundNote(refund: number, refunded: boolean): string | undefined {
  if (refund <= 0) return undefined;
  return refunded
    ? `${formatINR(refund)} has been refunded ${REFUND_SHOWS_UP}.`
    : `Your ${formatINR(refund)} refund is still being processed — contact support if it doesn't appear soon.`;
}

const EXPIRED_REASON = 'Not confirmed by the business in time';

/**
 * Scheduler: cancels a booking the business never confirmed before its start
 * time. Money is handled exactly like a provider cancellation (updateStatus →
 * CANCELLED): everything paid is refunded and coupon redemptions are left as
 * they are. The status flip is claimed atomically first (only while still
 * PENDING and past its start), so a provider confirming at the same moment
 * wins and nothing is refunded. Returns whether this call expired it.
 */
async function expireUnconfirmed(bookingId: string): Promise<boolean> {
  const claimed = await prisma.booking.updateMany({
    where: { id: bookingId, status: 'PENDING', startTime: { lte: new Date() } },
    data: {
      status: 'CANCELLED',
      cancelReason: EXPIRED_REASON,
      settledAt: settledAtFor('CANCELLED'),
    },
  });
  if (claimed.count === 0) return false;

  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { service: { select: { name: true } }, provider: { select: { userId: true } } },
  });
  if (!booking) return true;

  const refund = booking.paymentStatus !== 'REFUNDED' ? Math.max(0, booking.amountPaidMinor) : 0;
  const refunded = refund > 0 ? await refundPayment(booking.paymentRef, refund) : false;
  if (refunded) {
    await prisma.booking.update({ where: { id: bookingId }, data: { paymentStatus: 'REFUNDED' } });
  }

  let body = `Your booking for ${booking.serviceLabel ?? booking.service.name} was cancelled because the business didn't confirm it in time`;
  if (refund > 0) {
    body += refunded
      ? ` — ${formatINR(refund)} has been refunded ${REFUND_SHOWS_UP}`
      : ` — your ${formatINR(refund)} refund is still being processed`;
  }
  await notificationService.notify({
    userId: booking.userId,
    type: 'BOOKING_STATUS',
    title: 'Booking cancelled',
    body,
    entityType: 'BOOKING',
    entityId: bookingId,
  });
  await notificationService.notify({
    userId: booking.provider.userId,
    type: 'BOOKING_CANCELLED',
    title: 'Booking expired',
    body:
      `A booking for ${booking.serviceLabel ?? booking.service.name} was cancelled automatically — it wasn't confirmed before its start time` +
      (refund > 0 ? ` (${formatINR(refund)} ${refunded ? 'refunded' : 'refund pending'})` : ''),
    entityType: 'BOOKING',
    entityId: bookingId,
  });
  emailBookingEvent(bookingId, { kind: 'expired', note: refundNote(refund, refunded) });
  return true;
}

/** Customer cancels their own upcoming booking. */
async function cancelByCustomer(userId: string, bookingId: string) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.userId !== userId) throw ApiError.notFound('Booking not found');
  if (booking.status !== 'PENDING' && booking.status !== 'CONFIRMED') {
    throw ApiError.badRequest('This booking can no longer be cancelled.');
  }

  // Backing out of the payment step: the booking only ever existed as a hidden
  // hold, so just give the slot back — no notifications, emails or refunds.
  if (booking.unpaidHold) {
    await releaseHold(bookingId);
    const released = await prisma.booking.findUnique({ where: { id: bookingId }, select: bookingSelect });
    return present(released!);
  }

  // Money paid online that could be given back. Cash bookings have nothing to refund through us.
  const paidOnline =
    booking.paymentMethod !== 'CASH' &&
    booking.amountPaidMinor > 0 &&
    booking.paymentStatus !== 'REFUNDED';

  // Cancelling less than FREE_CANCEL_HOURS before the start (or after it) isn't refunded
  // automatically. The booking is cancelled and the customer's money is held while the business
  // answers a refund request: approve → full refund, decline → the business keeps the payment.
  if (paidOnline && !isFreeCancellation(booking.startTime)) {
    return requestRefundOnCancel(booking);
  }

  // Early enough: the full amount goes back to the customer straight away.
  const refund = paidOnline ? Math.max(0, booking.amountPaidMinor) : 0;
  const refunded = refund > 0 ? await refundPayment(booking.paymentRef, refund) : false;

  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: {
      status: 'CANCELLED',
      settledAt: new Date(),
      ...(refunded ? { paymentStatus: 'REFUNDED' as const } : {}),
    },
    select: bookingSelect,
  });

  // Let the business owner know the customer cancelled.
  const owner = await prisma.provider.findUnique({
    where: { id: booking.providerId },
    select: { userId: true },
  });
  if (owner) {
    await notificationService.notify({
      userId: owner.userId,
      type: 'BOOKING_CANCELLED',
      title: 'Booking cancelled',
      body: 'A customer cancelled their booking' + (refunded ? ` — ${formatINR(refund)} refunded` : ''),
      entityType: 'BOOKING',
      entityId: bookingId,
    });
  }
  emailBookingEvent(bookingId, {
    kind: 'cancelledByCustomer',
    note: refunded ? `${formatINR(refund)} was refunded to the customer.` : undefined,
  });

  // Confirm the refund to the customer, or flag a real Razorpay failure for manual follow-up.
  if (refund > 0) {
    await notificationService.notify({
      userId,
      type: 'BOOKING_STATUS',
      title: refunded ? 'Refund issued' : 'Refund pending',
      body: refunded
        ? `${formatINR(refund)} has been refunded for your cancelled booking ${REFUND_SHOWS_UP}`
        : `Your cancelled booking's ${formatINR(refund)} refund is still being processed — contact support if it doesn't appear soon.`,
      entityType: 'BOOKING',
      entityId: bookingId,
    });
  }

  return present(updated);
}

/** What a refund for this booking would send back to the customer. */
const refundAmountOf = (b: { onlinePaidMinor: number; amountPaidMinor: number }) =>
  Math.max(0, b.onlinePaidMinor > 0 ? b.onlinePaidMinor : b.amountPaidMinor);

/**
 * Late cancellation of a booking paid online: cancels it (the slot is freed) but keeps the money
 * where it is and opens a refund request for the business to answer.
 */
async function requestRefundOnCancel(booking: {
  id: string;
  userId: string;
  providerId: string;
  onlinePaidMinor: number;
  amountPaidMinor: number;
}) {
  const amount = refundAmountOf(booking);
  const updated = await prisma.booking.update({
    where: { id: booking.id },
    data: {
      status: 'CANCELLED',
      // Not settled yet: it counts toward earnings only if the business declines the refund.
      settledAt: null,
      refundRequestStatus: 'REQUESTED',
      refundRequestedAt: new Date(),
    },
    select: bookingSelect,
  });

  const owner = await prisma.provider.findUnique({
    where: { id: booking.providerId },
    select: { userId: true },
  });
  if (owner) {
    await notificationService.notify({
      userId: owner.userId,
      type: 'BOOKING_CANCELLED',
      title: 'Refund requested',
      body: `A customer cancelled less than ${FREE_CANCEL_HOURS} hours before the start time and asked for a ${formatINR(amount)} refund. Approve or decline it from the booking.`,
      entityType: 'BOOKING',
      entityId: booking.id,
    });
  }
  await notificationService.notify({
    userId: booking.userId,
    type: 'BOOKING_STATUS',
    title: 'Refund requested',
    body: `Your booking is cancelled. Because it was less than ${FREE_CANCEL_HOURS} hours before the start time, your ${formatINR(amount)} refund needs the business's approval. We'll tell you their decision.`,
    entityType: 'BOOKING',
    entityId: booking.id,
  });
  emailBookingEvent(booking.id, { kind: 'refundRequested', amountMinor: amount });

  return present(updated);
}

/** The business answers a late-cancellation refund request: approve (full refund) or decline. */
async function decideRefund(
  providerId: string,
  bookingId: string,
  decision: 'APPROVE' | 'DECLINE',
  reason?: string,
) {
  const booking = await prisma.booking.findUnique({ where: { id: bookingId } });
  if (!booking || booking.providerId !== providerId) throw ApiError.notFound('Booking not found');
  if (booking.refundRequestStatus !== 'REQUESTED') {
    throw ApiError.badRequest('There is no refund request waiting for an answer on this booking.');
  }
  const amount = refundAmountOf(booking);

  if (decision === 'DECLINE') {
    const note = reason?.trim() || null;
    const updated = await prisma.booking.update({
      where: { id: bookingId },
      data: {
        refundRequestStatus: 'DECLINED',
        refundDecidedAt: new Date(),
        refundDeclineReason: note,
        // The business keeps the payment, so it counts as earned from today.
        settledAt: new Date(),
      },
      select: providerBookingSelect,
    });
    await notificationService.notify({
      userId: booking.userId,
      type: 'BOOKING_STATUS',
      title: 'Refund declined',
      body: `The business declined your ${formatINR(amount)} refund request, so this payment is not refundable.${note ? ` Reason: ${note}` : ''}`,
      entityType: 'BOOKING',
      entityId: bookingId,
    });
    emailBookingEvent(bookingId, { kind: 'refundDeclined', amountMinor: amount, reason: note ?? undefined });
    return present(updated);
  }

  // Approve. Claim the request first so a double tap can't refund twice, and hand it back if the
  // gateway refuses so the business can try again.
  const claimed = await prisma.booking.updateMany({
    where: { id: bookingId, refundRequestStatus: 'REQUESTED' },
    data: { refundRequestStatus: 'APPROVED' },
  });
  if (claimed.count === 0) {
    throw ApiError.conflict('This refund request has already been answered.');
  }
  const refunded = await refundPayment(booking.paymentRef, amount);
  if (!refunded) {
    await prisma.booking.update({
      where: { id: bookingId },
      data: { refundRequestStatus: 'REQUESTED' },
    });
    throw ApiError.internal('The refund could not be processed right now. Please try again in a moment.');
  }
  const updated = await prisma.booking.update({
    where: { id: bookingId },
    data: { paymentStatus: 'REFUNDED', refundDecidedAt: new Date(), settledAt: new Date() },
    select: providerBookingSelect,
  });
  await notificationService.notify({
    userId: booking.userId,
    type: 'BOOKING_STATUS',
    title: 'Refund approved',
    body: `The business approved your refund. ${formatINR(amount)} has been refunded ${REFUND_SHOWS_UP}`,
    entityType: 'BOOKING',
    entityId: bookingId,
  });
  emailBookingEvent(bookingId, { kind: 'refundApproved', amountMinor: amount });
  return present(updated);
}

/** Customer moves their booking to a new time (same service). */
async function rescheduleByCustomer(userId: string, bookingId: string, startTime: string) {
  const booking = await prisma.booking.findUnique({
    where: { id: bookingId },
    include: { service: true },
  });
  if (!booking || booking.userId !== userId) throw ApiError.notFound('Booking not found');
  if (booking.status !== 'PENDING' && booking.status !== 'CONFIRMED') {
    throw ApiError.badRequest('This booking can no longer be rescheduled.');
  }

  const start = new Date(startTime);
  if (Number.isNaN(start.getTime())) throw ApiError.badRequest('Invalid start time');
  if (start.getTime() < Date.now()) throw ApiError.badRequest('Pick a time in the future');

  // Keep the booking's own length — it may cover several services.
  const end = new Date(start.getTime() + (booking.endTime.getTime() - booking.startTime.getTime()));

  const overlapping = await prisma.booking.findFirst({
    where: {
      providerId: booking.providerId,
      id: { not: bookingId },
      status: { not: 'CANCELLED' },
      startTime: { lt: end },
      endTime: { gt: start },
    },
    select: { id: true },
  });
  if (overlapping) throw ApiError.conflict('That slot was just taken. Please pick another time.');

  let updated;
  try {
    updated = await prisma.booking.update({
      where: { id: bookingId },
      data: {
        startTime: start,
        endTime: end,
        status: 'PENDING',
        // New time → the appointment reminders go out again for it.
        reminder24hSentAt: null,
        reminder1hSentAt: null,
      },
      select: bookingSelect,
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      throw ApiError.conflict('That slot was just taken. Please pick another time.');
    }
    throw err;
  }

  // The business has to re-confirm the new time — let the owner know.
  const owner = await prisma.provider.findUnique({
    where: { id: booking.providerId },
    select: { userId: true },
  });
  if (owner) {
    await notificationService.notify({
      userId: owner.userId,
      type: 'BOOKING_PLACED',
      title: 'Booking rescheduled',
      body: `A customer moved their ${booking.serviceLabel ?? booking.service.name} booking to ${formatDateTimeIST(start)} — please confirm the new time`,
      entityType: 'BOOKING',
      entityId: bookingId,
    });
  }
  emailBookingEvent(bookingId, { kind: 'rescheduledByCustomer', previousStart: booking.startTime });

  return present(updated);
}

export const bookingService = {
  releaseHold,
  releaseExpiredHolds,
  finalizeAfterPayment,
  create,
  listMine,
  bookedSlots,
  listForProvider,
  listForOwner,
  updateStatus,
  cancelByCustomer,
  decideRefund,
  rescheduleByCustomer,
  expireUnconfirmed,
};
