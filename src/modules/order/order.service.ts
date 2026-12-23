import { OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { ApiError } from '@/utils/ApiError';
import { isRazorpayConfigured, refundPayment } from '@/lib/razorpay';
import { REFUND_SHOWS_UP } from '@/utils/refund';
import { notificationService, formatINR } from '@/modules/notification/notification.service';
import {
  platformCouponService,
  ResolvedCheckoutCoupon,
} from '@/modules/platformCoupon/platformCoupon.service';
import { platformConfigService } from '@/modules/platformConfig/platformConfig.service';
import { commissionService } from '@/modules/commission/commission.service';
import { visibleToCustomers } from '@/modules/provider/provider.visibility';
import { settledAtFor } from '@/modules/commission/commission.calc';
import { CreateOrderInput } from './order.types';

// Customer-facing copy for each order status the provider can move an order to.
const ORDER_STATUS_COPY: Record<OrderStatus, string> = {
  PENDING: 'Your order was received',
  CONFIRMED: 'Your order has been confirmed',
  READY: 'Your order is ready for pickup',
  COMPLETED: 'Your order is complete — thank you!',
  CANCELLED: 'Your order was cancelled',
  NO_SHOW: "You didn't collect your order",
};

// A no-show forfeits whatever was paid instead of refunding it — this many
// repeat no-shows (on a CASH order, where there's nothing to forfeit)
// escalates the warning to mention charges/blocking.
const NO_SHOW_WARNING_THRESHOLD = 3;

// What the customer app sees for each order (with business + product images).
const orderInclude = {
  items: { include: { product: { select: { imageUrl: true } } } },
  provider: {
    select: {
      id: true,
      businessName: true,
      phone: true,
      images: true,
      category: { select: { slug: true, name: true } },
    },
  },
  review: { select: { id: true, rating: true } },
  productReviews: { select: { productId: true, rating: true } },
} satisfies Prisma.OrderInclude;

// What the provider dashboard sees for each order (adds the customer).
const providerOrderInclude = {
  items: { include: { product: { select: { imageUrl: true } } } },
  user: { select: { fullName: true, phone: true } },
  provider: { select: { id: true, businessName: true } },
} satisfies Prisma.OrderInclude;

// Allowed provider-driven order transitions.
const PROVIDER_ORDER_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PENDING: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['READY', 'CANCELLED'],
  READY: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
  COMPLETED: [],
  CANCELLED: [],
  NO_SHOW: [],
};

/** Ops that put an order's items back into stock (used when cancelling).
 * Skips products that are currently on unlimitedStock (nothing was ever
 * decremented for them) or no longer exist. */
async function restoreStockOps(items: { productId: string | null; quantity: number }[]) {
  const withIds = items.filter((i): i is { productId: string; quantity: number } => !!i.productId);
  const products = await prisma.product.findMany({
    where: { id: { in: withIds.map((i) => i.productId) } },
    select: { id: true, unlimitedStock: true },
  });
  const trackedIds = new Set(products.filter((p) => !p.unlimitedStock).map((p) => p.id));
  return withIds
    .filter((i) => trackedIds.has(i.productId))
    .map((i) =>
      prisma.product.update({
        where: { id: i.productId },
        data: { stockQty: { increment: i.quantity } },
      }),
    );
}

export interface OrderLine {
  productId: string;
  name: string;
  measure: string;
  priceMinor: number;
  priceQty: number;
  unit: string;
  quantity: number;
  lineTotal: number;
  unlimitedStock: boolean;
}

/** A validated, price-locked cart — everything needed to actually place the
 * order, computed once so a payment attempt and its eventual confirmation
 * agree on exactly what was charged. */
export interface OrderPlan {
  providerId: string;
  providerUserId: string;
  businessName: string;
  method: 'ONLINE' | 'CASH' | 'PARTIAL';
  note?: string;
  lines: OrderLine[];
  subtotal: number;
  discountMinor: number;
  appliedCoupon: ResolvedCheckoutCoupon | null;
  couponCode: string | null;
  total: number; // subtotal − discount
  depositMinor: number; // only meaningful for PARTIAL
}

/**
 * Validates a cart against live stock/coupon rules and locks in prices. This
 * is the shared first half of order creation — used both for orders placed
 * immediately (CASH, or test mode with no live Razorpay keys) and for the
 * pay-then-place flow (payment.service creates the real order only once the
 * payment is confirmed).
 */
async function buildOrderPlan(input: CreateOrderInput): Promise<OrderPlan> {
  const provider = await prisma.provider.findFirst({
    where: { id: input.providerId, ...visibleToCustomers },
  });
  if (!provider) throw ApiError.badRequest('This store is not available');
  if (provider.type !== 'STORE') {
    throw ApiError.badRequest('This business does not take product orders');
  }

  const productIds = input.items.map((i) => i.productId);
  const products = await prisma.product.findMany({
    where: { id: { in: productIds }, providerId: provider.id, isActive: true },
  });
  const byId = new Map(products.map((p) => [p.id, p]));

  let subtotal = 0;
  const lines: OrderLine[] = input.items.map((i) => {
    const p = byId.get(i.productId);
    if (!p) throw ApiError.badRequest('A product in your cart is no longer available');
    const amount = i.quantity; // base units (e.g. grams)
    if (amount <= 0) throw ApiError.badRequest('Invalid quantity');
    if (amount < p.stepQty) {
      throw ApiError.badRequest(`Minimum for ${p.name} is ${p.stepQty} ${p.unit}`);
    }
    if (p.unlimitedStock) {
      // No real count to compare against — just a plain in/out-of-stock flag.
      if (p.stockQty <= 0) throw ApiError.badRequest(`${p.name} is currently out of stock`);
    } else if (p.stockQty < amount) {
      throw ApiError.badRequest(`Only ${p.stockQty} ${p.unit} of ${p.name} left in stock`);
    }
    // Price scales with the amount: (amount / priceQty) × priceMinor.
    const lineTotal = Math.round((amount / p.priceQty) * p.priceMinor);
    subtotal += lineTotal;
    return {
      productId: p.id,
      name: p.name,
      measure: p.measure,
      priceMinor: p.priceMinor,
      priceQty: p.priceQty,
      unit: p.unit,
      quantity: amount,
      lineTotal,
      unlimitedStock: p.unlimitedStock,
    };
  });

  // Apply a coupon (if any) to the subtotal; the discount comes off the total.
  // Checked against this store's own coupons first, then platform-wide ones.
  let discountMinor = 0;
  let appliedCoupon: ResolvedCheckoutCoupon | null = null;
  let couponCode: string | null = null;
  if (input.couponCode) {
    appliedCoupon = await platformCouponService.resolveCheckoutCoupon(
      provider.id,
      input.couponCode,
      {
        subtotalMinor: subtotal,
        items: lines.map((l) => ({ productId: l.productId, lineTotalMinor: l.lineTotal })),
        categoryId: provider.categoryId,
      },
      'ORDER',
    );
    discountMinor = appliedCoupon.discountMinor;
    couponCode = appliedCoupon.code;
  }

  const total = subtotal - discountMinor;
  const method = input.paymentMethod ?? 'ONLINE';

  if (method === 'CASH') {
    if (!provider.codEnabled) {
      throw ApiError.badRequest('This store doesn’t accept Cash on Delivery.');
    }
    const blocked = lines.filter((l) => !byId.get(l.productId)?.codEnabled);
    if (blocked.length > 0) {
      throw ApiError.badRequest(
        `Cash on Delivery isn't available for ${blocked.map((l) => l.name).join(', ')}. ` +
          `Choose online payment or remove ${blocked.length > 1 ? 'these items' : 'this item'} from your order.`,
      );
    }
  }

  if (method === 'PARTIAL') {
    if (!provider.partialPayEnabled) {
      throw ApiError.badRequest('This store doesn’t accept partial payment.');
    }
    const blocked = lines.filter((l) => !byId.get(l.productId)?.partialPayEnabled);
    if (blocked.length > 0) {
      throw ApiError.badRequest(
        `Partial payment isn't available for ${blocked.map((l) => l.name).join(', ')}. ` +
          `Choose full online payment or remove ${blocked.length > 1 ? 'these items' : 'this item'} from your order.`,
      );
    }
  }

  const depositPct = method === 'PARTIAL' ? provider.depositPercent || 20 : 0;
  const depositMinor = Math.max(0, Math.round((total * depositPct) / 100));

  return {
    providerId: provider.id,
    providerUserId: provider.userId,
    businessName: provider.businessName,
    method,
    note: input.note,
    lines,
    subtotal,
    discountMinor,
    appliedCoupon,
    couponCode,
    total,
    depositMinor,
  };
}

/** How much to charge online now: the deposit for PARTIAL, the full total otherwise. */
function chargeForPlan(plan: OrderPlan): number {
  return plan.method === 'PARTIAL' ? Math.max(100, plan.depositMinor) : plan.total;
}

/**
 * Persists a validated plan as a real order: decrements stock, redeems the
 * coupon, clears the matching cart items, and notifies the store owner. Only
 * called once payment has actually settled (immediately for CASH/test mode,
 * or after a confirmed online payment) — never for a payment that might fail.
 */
async function finalizeOrderPlan(
  userId: string,
  plan: OrderPlan,
  payment: {
    amountPaidMinor: number;
    paymentStatus: 'PENDING' | 'PARTIAL' | 'PAID';
    status: 'PENDING' | 'CONFIRMED';
    razorpayOrderId?: string;
    paymentRef?: string;
    /** This order's share of the gateway fee, when one payment covered several orders. */
    gatewayFeeMinor?: number;
  },
) {
  const productIds = plan.lines.map((l) => l.productId);
  // The platform's cut is fixed now, and whatever went through the gateway is
  // recorded (with its estimated fee) so earnings can tell online from cash.
  const commissionBps = await commissionService.rateBpsFor(plan.providerId);
  const online =
    payment.gatewayFeeMinor !== undefined
      ? { onlinePaidMinor: payment.amountPaidMinor, gatewayFeeMinor: payment.gatewayFeeMinor }
      : await commissionService.onlinePaymentFields(payment.amountPaidMinor);

  const order = await prisma.$transaction(async (tx) => {
    const created = await tx.order.create({
      data: {
        userId,
        providerId: plan.providerId,
        status: payment.status,
        note: plan.note,
        amountMinor: plan.total,
        discountMinor: plan.discountMinor,
        couponCode: plan.couponCode,
        amountPaidMinor: payment.amountPaidMinor,
        currency: 'INR',
        paymentMethod: plan.method,
        paymentStatus: payment.paymentStatus,
        razorpayOrderId: payment.razorpayOrderId,
        paymentRef: payment.paymentRef,
        commissionBps,
        ...online,
        items: {
          create: plan.lines.map((l) => ({
            productId: l.productId,
            name: l.name,
            measure: l.measure,
            priceMinor: l.priceMinor,
            priceQty: l.priceQty,
            unit: l.unit,
            quantity: l.quantity,
            unlimitedStock: l.unlimitedStock,
          })),
        },
      },
      include: orderInclude,
    });

    for (const l of plan.lines) {
      if (l.unlimitedStock) continue;
      await tx.product.update({
        where: { id: l.productId },
        data: { stockQty: { decrement: l.quantity } },
      });
    }

    // The ordered items leave the cart.
    await tx.cartItem.deleteMany({ where: { userId, productId: { in: productIds } } });

    // Count the coupon redemption.
    if (plan.appliedCoupon) {
      await platformCouponService.redeem(tx, plan.appliedCoupon);
    }

    return created;
  });

  // Tell the store owner a new order came in.
  await notificationService.notify({
    userId: plan.providerUserId,
    type: 'ORDER_PLACED',
    title: 'New order',
    body: `You have a new order for ${formatINR(plan.total)}`,
    entityType: 'ORDER',
    entityId: order.id,
  });

  return order;
}

/**
 * Places a pickup order for a STORE business. CASH orders (and, in test mode
 * with no live Razorpay keys, ONLINE/PARTIAL) are placed immediately. With
 * live keys configured, ONLINE/PARTIAL must go through the payment endpoints
 * instead — the order is only created once that payment is confirmed, so a
 * failed or abandoned checkout never leaves a "placed" order or reserved stock
 * behind.
 */
async function create(userId: string, input: CreateOrderInput) {
  const plan = await buildOrderPlan(input);
  if (plan.method === 'CASH') {
    const customer = await prisma.user.findUnique({
      where: { id: userId },
      select: { codDisabled: true },
    });
    if (customer?.codDisabled) {
      throw ApiError.badRequest(
        'Cash on Delivery isn’t available for your account — pay online or with a partial deposit instead.',
      );
    }
  }
  const configured = isRazorpayConfigured();

  if (configured && plan.method !== 'CASH') {
    throw ApiError.badRequest('Use the payment checkout to complete this order.');
  }

  let amountPaidMinor = 0;
  let paymentStatus: 'PENDING' | 'PARTIAL' | 'PAID' = 'PENDING';
  let status: 'PENDING' | 'CONFIRMED' = 'PENDING';
  if (!configured && plan.method === 'ONLINE') {
    amountPaidMinor = plan.total;
    paymentStatus = 'PAID';
    status = 'CONFIRMED';
  } else if (!configured && plan.method === 'PARTIAL') {
    amountPaidMinor = chargeForPlan(plan);
    paymentStatus = 'PARTIAL';
    status = 'CONFIRMED';
  }
  const simulated = !configured && (plan.method === 'ONLINE' || plan.method === 'PARTIAL');

  const order = await finalizeOrderPlan(userId, plan, { amountPaidMinor, paymentStatus, status });
  return { order, simulated };
}

/** The logged-in customer's orders (newest first). */
async function listMine(userId: string) {
  return prisma.order.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    include: orderInclude,
  });
}

/** Customer cancels their own order (while still cancellable); restores stock. */
/** A line's price, computed the same way buildOrderPlan does. */
function lineTotal(i: { quantity: number; priceQty: number; priceMinor: number }): number {
  return Math.round((i.quantity / i.priceQty) * i.priceMinor);
}

/**
 * How much of amountPaidMinor to refund when an order is cancelled or marked
 * no-show. Ordinary tracked-stock items always refund in full — they just go
 * back on the shelf (restoreStockOps already handles that separately). A
 * made-to-order item (unlimitedStock, snapshotted per line at order time)
 * only refunds if nothing has started yet (still PENDING); once the store
 * has accepted/is preparing it, that portion is forfeited instead — and for
 * a mixed cart, only its proportional share of whatever was actually paid.
 */
function computeRefund(
  order: { amountPaidMinor: number; paymentStatus: string; status: OrderStatus },
  items: { quantity: number; priceQty: number; priceMinor: number; unlimitedStock: boolean }[],
): number {
  if (order.paymentStatus === 'REFUNDED' || order.amountPaidMinor <= 0) return 0;
  if (order.status === 'PENDING') return order.amountPaidMinor;

  const staticSubtotal = items
    .filter((i) => !i.unlimitedStock)
    .reduce((s, i) => s + lineTotal(i), 0);
  const totalSubtotal = items.reduce((s, i) => s + lineTotal(i), 0);
  if (totalSubtotal <= 0) return 0;
  return Math.round(order.amountPaidMinor * (staticSubtotal / totalSubtotal));
}

async function cancelByCustomer(userId: string, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, provider: { select: { userId: true } } },
  });
  if (!order || order.userId !== userId) throw ApiError.notFound('Order not found');
  if (order.status !== 'PENDING' && order.status !== 'CONFIRMED') {
    throw ApiError.badRequest('This order can no longer be cancelled.');
  }

  // `refund` is the intended amount (could be 0, the full amountPaidMinor, or
  // a proportional share for a mixed cart); `refunded` is whether the actual
  // Razorpay call for that amount succeeded — kept separate so a mixed-cart
  // partial refund is never confused with a full refund that merely failed.
  const refund = computeRefund(order, order.items);
  const forfeited = order.amountPaidMinor - refund;
  const fullIntended = refund >= order.amountPaidMinor;
  const refunded = refund > 0 ? await refundPayment(order.paymentRef, refund) : false;

  await prisma.$transaction([
    ...(await restoreStockOps(order.items)),
    prisma.order.update({
      where: { id: orderId },
      data: {
        status: 'CANCELLED',
        settledAt: new Date(),
        ...(refunded
          ? {
              refundedMinor: refund,
              ...(fullIntended ? { paymentStatus: 'REFUNDED' as const } : {}),
            }
          : {}),
      },
    }),
  ]);

  // Let the store owner know the customer cancelled.
  await notificationService.notify({
    userId: order.provider.userId,
    type: 'ORDER_CANCELLED',
    title: 'Order cancelled',
    body:
      `A customer cancelled their ${formatINR(order.amountMinor)} order` +
      (refund === 0 && order.amountPaidMinor > 0
        ? ' — already being prepared, so the payment was not refunded'
        : refunded && fullIntended
          ? ` — ${formatINR(refund)} refunded`
          : refunded
            ? ` — ${formatINR(refund)} refunded, ${formatINR(forfeited)} not refunded (already being prepared)`
            : ''),
    entityType: 'ORDER',
    entityId: orderId,
  });

  // Confirm the refund to the customer — fully, partially, or not at all,
  // depending on how much of the order had already started being prepared —
  // or flag a real Razorpay failure for manual follow-up.
  if (refund === 0 && order.amountPaidMinor > 0) {
    await notificationService.notify({
      userId,
      type: 'ORDER_STATUS',
      title: 'Order cancelled',
      body: "Your payment isn't refundable since the store had already started preparing your order.",
      entityType: 'ORDER',
      entityId: orderId,
    });
  } else if (refund > 0 && !fullIntended) {
    await notificationService.notify({
      userId,
      type: 'ORDER_STATUS',
      title: refunded ? 'Partial refund issued' : 'Refund pending',
      body: refunded
        ? `${formatINR(refund)} has been refunded ${REFUND_SHOWS_UP}; ${formatINR(forfeited)} isn't refundable since those items were already being prepared.`
        : `Your cancelled order's ${formatINR(refund)} refund is still being processed — contact support if it doesn't appear soon.`,
      entityType: 'ORDER',
      entityId: orderId,
    });
  } else if (refund > 0) {
    await notificationService.notify({
      userId,
      type: 'ORDER_STATUS',
      title: refunded ? 'Refund issued' : 'Refund pending',
      body: refunded
        ? `${formatINR(refund)} has been refunded for your cancelled order ${REFUND_SHOWS_UP}`
        : `Your cancelled order's ${formatINR(refund)} refund is still being processed — contact support if it doesn't appear soon.`,
      entityType: 'ORDER',
      entityId: orderId,
    });
  }

  return prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
}

// ── Provider side ────────────────────────────────────────────────────────────

/** All orders across every business owned by this provider (management view). */
async function listForOwner(userId: string) {
  return prisma.order.findMany({
    where: { provider: { userId } },
    orderBy: { createdAt: 'desc' },
    include: providerOrderInclude,
  });
}

/** Loads an order with items, enforcing provider ownership. */
async function getOwnedOrder(userId: string, orderId: string) {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { items: true, provider: { select: { userId: true } } },
  });
  if (!order || order.provider.userId !== userId) throw ApiError.notFound('Order not found');
  return order;
}

/** Provider advances an order's status (confirm → ready → completed, or cancel). */
async function updateStatus(userId: string, orderId: string, status: OrderStatus, reason?: string) {
  const order = await getOwnedOrder(userId, orderId);
  if (!PROVIDER_ORDER_TRANSITIONS[order.status].includes(status)) {
    throw ApiError.badRequest(
      `A ${order.status.toLowerCase()} order can't be marked ${status.toLowerCase()}.`,
    );
  }
  // A no-show can only be called once the customer had a fair, configurable
  // window to come collect it (defaults to 24h from when it was marked ready).
  if (status === 'NO_SHOW') {
    const { orderPickupWindowHours } = await platformConfigService.getConfig();
    const windowMs = orderPickupWindowHours * 60 * 60 * 1000;
    if (!order.readyAt || order.readyAt.getTime() + windowMs > Date.now()) {
      throw ApiError.badRequest(
        `You can only mark an order no-show after the ${orderPickupWindowHours}h pickup window has passed.`,
      );
    }
  }
  // A provider cancelling always refunds in full — that's the business's own
  // call, not the customer's fault. A no-show instead applies the same
  // made-to-order-aware split as a customer's own late cancellation.
  const refund =
    status === 'CANCELLED' && order.paymentStatus !== 'REFUNDED'
      ? Math.max(0, order.amountPaidMinor)
      : status === 'NO_SHOW'
        ? computeRefund(order, order.items)
        : 0;
  const forfeited = order.amountPaidMinor - refund;
  const fullIntended = refund >= order.amountPaidMinor;
  const refunded = refund > 0 ? await refundPayment(order.paymentRef, refund) : false;
  const cancelReason =
    status === 'CANCELLED' || status === 'NO_SHOW' ? reason?.trim() || null : undefined;

  if (status === 'CANCELLED' || status === 'NO_SHOW') {
    // Stock still goes back either way — a physical item can be resold even
    // though the payment for a no-show isn't refunded.
    await prisma.$transaction([
      ...(await restoreStockOps(order.items)),
      prisma.order.update({
        where: { id: orderId },
        data: {
          status,
          cancelReason,
          settledAt: new Date(),
          ...(refunded
            ? {
                refundedMinor: refund,
                ...(fullIntended ? { paymentStatus: 'REFUNDED' as const } : {}),
              }
            : {}),
        },
      }),
    ]);
  } else {
    await prisma.order.update({
      where: { id: orderId },
      data: {
        status,
        settledAt: settledAtFor(status),
        ...(status === 'CONFIRMED' ? { confirmedAt: new Date() } : {}),
        ...(status === 'READY' ? { readyAt: new Date() } : {}),
      },
    });
  }

  // Keep the customer posted on their order (mention the refund / reason when cancelling).
  let body = ORDER_STATUS_COPY[status];
  if (status === 'CANCELLED') {
    if (refund > 0) {
      body = refunded
        ? `Your order was cancelled — ${formatINR(refund)} has been refunded ${REFUND_SHOWS_UP}`
        : `Your order was cancelled — your ${formatINR(refund)} refund is still being processed`;
    }
    if (cancelReason) body += `: ${cancelReason}`;
  } else if (status === 'NO_SHOW') {
    if (order.paymentMethod === 'CASH') {
      // The status update above already landed, so this order itself is
      // counted here too — the raw count already includes it.
      const totalNoShows = await prisma.order.count({
        where: { userId: order.userId, status: 'NO_SHOW' },
      });
      body =
        totalNoShows >= NO_SHOW_WARNING_THRESHOLD
          ? `${body} — repeated no-shows may lead to charges or your account being blocked.`
          : `${body} — please collect your orders on time.`;
    } else if (refund > 0 && !fullIntended) {
      body = `${body} — ${formatINR(refund)} will be refunded, but ${formatINR(forfeited)} isn't since those items were already being prepared.`;
    } else if (order.amountPaidMinor > 0) {
      body = `${body} — your payment isn't refundable since you didn't collect it.`;
    }
    if (cancelReason) body += `: ${cancelReason}`;
  }
  await notificationService.notify({
    userId: order.userId,
    type: 'ORDER_STATUS',
    title: 'Order update',
    body,
    entityType: 'ORDER',
    entityId: orderId,
  });

  return prisma.order.findUnique({ where: { id: orderId }, include: providerOrderInclude });
}

/** Provider records that a cash / unpaid order was paid in person. */
async function collectPayment(userId: string, orderId: string) {
  const order = await getOwnedOrder(userId, orderId);
  if (order.status === 'CANCELLED') throw ApiError.badRequest('This order was cancelled');
  if (order.paymentStatus === 'PAID' || order.amountPaidMinor >= order.amountMinor) {
    throw ApiError.badRequest('This order is already paid');
  }
  await prisma.order.update({
    where: { id: orderId },
    data: { amountPaidMinor: order.amountMinor, paymentStatus: 'PAID' },
  });
  return prisma.order.findUnique({ where: { id: orderId }, include: providerOrderInclude });
}

export const orderService = {
  create,
  listMine,
  cancelByCustomer,
  listForOwner,
  updateStatus,
  collectPayment,
  // Exposed for payment.service's pay-then-place checkout flow.
  buildOrderPlan,
  chargeForPlan,
  finalizeOrderPlan,
};
