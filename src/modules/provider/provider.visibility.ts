import { ApprovalStatus, Prisma } from '@prisma/client';

/**
 * A business customers can see and book: it's active, hasn't been blocked by
 * an admin, and its owner's account hasn't been blocked or deleted either
 * (blocking or deleting the owner hides every business they run), it has been approved
 * by a Saral admin, and it has opening hours set (at least one open day). One
 * definition so listings, search, detail pages, bookings and orders can't
 * drift apart on this rule.
 */
export const visibleToCustomers = {
  isActive: true,
  // A new business waits for a Saral admin's approval; pending and rejected ones stay hidden.
  approvalStatus: ApprovalStatus.APPROVED,
  isBlocked: false,
  // A deleted account is deactivated (isActive: false), not removed.
  user: { isBlocked: false, isActive: true },
  // Until the owner has opened at least one day, the business would show as "closed"
  // every day — so it stays hidden (and unbookable) until they set their hours.
  businessHours: { some: { isOpen: true } },
  // SERVICES-ONLY: product (STORE) businesses hidden from customers for launch (also blocks orders/bookings on them) — remove the next line to re-enable.
  type: 'SERVICE',
} satisfies Prisma.ProviderWhereInput;
