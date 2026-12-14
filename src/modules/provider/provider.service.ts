import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { logger } from '@/utils/logger';
import { ApiError } from '@/utils/ApiError';
import {
  compareBySort,
  distanceFrom,
  pickRadiusTier,
  resolveOrigin,
  withinMaxBox,
} from '@/modules/geo/nearby';
import { visibleToCustomers } from './provider.visibility';
import {
  CreateProviderInput,
  ListProviderQuery,
  UpdateProviderInput,
  BusinessHourInput,
  DateHourInput,
} from './provider.types';

// Public views show only active services.
const publicInclude = {
  category: true,
  subcategory: true,
  services: { where: { isActive: true }, orderBy: { createdAt: 'asc' } },
  businessHours: { orderBy: { dayOfWeek: 'asc' } },
} satisfies Prisma.ProviderInclude;

// The owner sees ALL their services/products (so they can re-enable inactive ones).
const ownerInclude = {
  category: true,
  subcategory: true,
  services: { orderBy: { createdAt: 'asc' } },
  products: { orderBy: { createdAt: 'asc' } },
  businessHours: { orderBy: { dayOfWeek: 'asc' } },
} satisfies Prisma.ProviderInclude;

/** Every non-location filter shared across all tiers of a listing. */
function buildBaseWhere(query: ListProviderQuery): Prisma.ProviderWhereInput {
  const where: Prisma.ProviderWhereInput = { ...visibleToCustomers };

  if (query.categorySlug) where.category = { slug: query.categorySlug };
  if (query.subcategorySlug) where.subcategory = { slug: query.subcategorySlug };
  // SERVICES-ONLY: type filter disabled so ?type=STORE can't override the SERVICE-only rule in visibleToCustomers — uncomment the line below to re-enable.
  // if (query.type) where.type = query.type;
  if (query.minRating) where.ratingAvg = { gte: query.minRating };
  if (query.search) {
    if (query.type === 'SERVICE') {
      // "Service" search matches what the business offers (e.g. "haircut"),
      // not the business's own name.
      where.services = {
        some: { isActive: true, name: { contains: query.search, mode: 'insensitive' } },
      };
    } else {
      // Business-name search — the mobile app's "Business" and "All" search
      // types call this by name only; "All" separately searches services and
      // products via their own endpoints and merges the results client-side.
      where.OR = [
        { businessName: { contains: query.search, mode: 'insensitive' } },
        { description: { contains: query.search, mode: 'insensitive' } },
      ];
    }
  }
  // Open right now, per the weekly schedule (date-specific overrides aren't
  // considered here — this is a quick filter, not the booking-time check).
  if (query.openNow) {
    const now = new Date();
    const hhmm = now.toTimeString().slice(0, 5); // "HH:MM", local server time
    where.businessHours = {
      some: { dayOfWeek: now.getDay(), isOpen: true, openTime: { lte: hhmm }, closeTime: { gte: hhmm } },
    };
  }
  return where;
}

export type LocationScope = 'postalCode' | 'city' | 'state' | null;

/** Public listing with category/city/postal/geo/text filters + pagination. */
async function list(query: ListProviderQuery) {
  const baseWhere = buildBaseWhere(query);

  // Distance rings: when we can place the customer (GPS coordinates, or the
  // centre of their PIN code / city), show businesses within 10 km, widening
  // to 20 → 50 → 100 km only while a ring comes up empty. Postal/city/state
  // text matching below is only the fallback for when we can't place them.
  const origin = await resolveOrigin(query);
  if (origin) {
    const candidates = await prisma.provider.findMany({
      where: { ...baseWhere, ...withinMaxBox(origin) },
      include: publicInclude,
    });
    const withDistance = candidates.map((p) => ({
      ...p,
      distanceKm: distanceFrom(origin, p.latitude, p.longitude),
    }));
    const { items: inRing, radiusKm } = pickRadiusTier(withDistance);
    inRing.sort(compareBySort(query.sort));

    const total = inRing.length;
    const skip = (query.page - 1) * query.limit;
    return {
      items: inRing.slice(skip, skip + query.limit),
      pagination: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
      },
      locationScope: null as LocationScope,
      radiusKm,
    };
  }

  // Ordering: highest rated (default), most reviewed, or newest. ('nearest'
  // without coordinates falls back to this — there's nothing to sort by.)
  const orderBy: Prisma.ProviderOrderByWithRelationInput[] =
    query.sort === 'reviews'
      ? [{ ratingCount: 'desc' }, { ratingAvg: 'desc' }]
      : query.sort === 'newest'
        ? [{ createdAt: 'desc' }]
        : [{ ratingAvg: 'desc' }, { ratingCount: 'desc' }];

  const skip = (query.page - 1) * query.limit;

  // Tiered location fallback: try an exact postal-code match first, then
  // widen to the city, then the state — only using tiers whose value the
  // customer actually has (e.g. no city known just skips that tier). Each
  // tier is only queried if the previous one came back empty, so a customer
  // whose exact area has listings never even sees a wider tier attempted.
  const tiers: { scope: Exclude<LocationScope, null>; where: Prisma.ProviderWhereInput }[] = [];
  if (query.postalCode) {
    tiers.push({ scope: 'postalCode', where: { postalCode: { startsWith: query.postalCode } } });
  }
  if (query.city) {
    tiers.push({ scope: 'city', where: { city: { equals: query.city, mode: 'insensitive' } } });
  }
  if (query.state) {
    tiers.push({ scope: 'state', where: { state: { equals: query.state, mode: 'insensitive' } } });
  }

  let locationScope: LocationScope = null;
  let where: Prisma.ProviderWhereInput = baseWhere;

  for (const tier of tiers) {
    const tierWhere = { ...baseWhere, ...tier.where };
    // eslint-disable-next-line no-await-in-loop
    const count = await prisma.provider.count({ where: tierWhere });
    where = tierWhere;
    locationScope = tier.scope;
    // Found something at this tier — stop widening. Otherwise `where`/
    // `locationScope` are left pointing at the last (widest) tier tried, so
    // an all-empty search can still report how far it looked.
    if (count > 0) break;
  }

  const [items, total] = await Promise.all([
    prisma.provider.findMany({
      where,
      skip,
      take: query.limit,
      orderBy,
      include: publicInclude,
    }),
    prisma.provider.count({ where }),
  ]);

  return {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.ceil(total / query.limit),
    },
    locationScope,
    radiusKm: null as number | null,
  };
}

/**
 * Distinct customers from `postalCode` who've completed a booking or order
 * with this provider — "N people from your area used this provider" social
 * proof. Self-inclusion (the viewer's own past visits) isn't excluded since
 * this endpoint is public/anonymous-friendly and has no reliable viewer identity.
 */
async function areaUsageCount(providerId: string, postalCode: string): Promise<number> {
  const [bookingUsers, orderUsers] = await Promise.all([
    prisma.booking.findMany({
      where: { providerId, status: 'COMPLETED', user: { postalCode } },
      select: { userId: true },
      distinct: ['userId'],
    }),
    prisma.order.findMany({
      where: { providerId, status: 'COMPLETED', user: { postalCode } },
      select: { userId: true },
      distinct: ['userId'],
    }),
  ]);
  return new Set([...bookingUsers.map((b) => b.userId), ...orderUsers.map((o) => o.userId)]).size;
}

async function getById(id: string, viewerPostalCode?: string) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const provider = await prisma.provider.findUnique({
    where: { id },
    include: {
      ...publicInclude,
      // Future date-specific overrides, so the app can adjust availability.
      dateHours: { where: { date: { gte: today } }, orderBy: { date: 'asc' } },
      // Catalog for STORE businesses (active items only), grouped by section.
      products: {
        where: { isActive: true },
        orderBy: [{ section: 'asc' }, { createdAt: 'asc' }],
        include: { productType: { select: { slug: true, name: true, iconUrl: true } } },
      },
    },
  });
  // Blocked by an admin (the business, or its owner's whole account) reads as gone.
  const visible = provider
    ? await prisma.provider.findFirst({ where: { id, ...visibleToCustomers }, select: { id: true } })
    : null;
  if (!provider || !visible) throw ApiError.notFound('Provider not found');

  const areaCount = viewerPostalCode ? await areaUsageCount(id, viewerPostalCode) : null;

  // Most-booked services first, so the app can lead with the popular ones. Ties
  // (and never-booked services) keep their listing order — Array.sort is stable.
  const counts = await prisma.bookingItem.groupBy({
    by: ['serviceId'],
    where: {
      serviceId: { in: provider.services.map((s) => s.id) },
      booking: { status: { not: 'CANCELLED' }, unpaidHold: false },
    },
    _count: { _all: true },
  });
  const bookedBy = new Map(counts.map((c) => [c.serviceId, c._count._all]));
  const services = provider.services
    .map((svc) => ({ ...svc, bookedCount: bookedBy.get(svc.id) ?? 0 }))
    .sort((a, b) => b.bookedCount - a.bookedCount);

  return { ...provider, services, areaCount };
}

/**
 * Create a new business owned by the logged-in PROVIDER (many allowed).
 * Provider accounts are separate from customer accounts, so the caller is
 * already a PROVIDER (enforced by the route) — no role promotion needed.
 */
/**
 * A business has to have coordinates to show up in "near me" (distance-ring)
 * results. When the owner didn't pin it on a map, use the centre of its PIN
 * code (or city/state) — approximate, but enough to place it in the right ring.
 */
async function guessCoords(input: {
  latitude?: number | null;
  longitude?: number | null;
  postalCode?: string | null;
  city?: string | null;
  state?: string | null;
}): Promise<{ latitude: number; longitude: number } | null> {
  if (input.latitude != null && input.longitude != null) return null;
  if (!input.postalCode && !input.city && !input.state) return null;
  const place = {
    postalCode: input.postalCode ?? undefined,
    city: input.city ?? undefined,
    state: input.state ?? undefined,
  };
  let origin = await resolveOrigin(place);
  if (!origin) {
    // The free geocoder sometimes rate-limits or times out; one retry avoids silently
    // leaving a business at its old spot because of a single hiccup.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    origin = await resolveOrigin(place);
  }
  return origin ? { latitude: origin.lat, longitude: origin.lng } : null;
}

async function create(userId: string, input: CreateProviderInput) {
  const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
  if (!category) throw ApiError.badRequest('Invalid categoryId');

  const coords = await guessCoords(input);
  return prisma.provider.create({ data: { ...input, ...(coords ?? {}), userId }, include: ownerInclude });
}

/** All businesses owned by the logged-in provider (for the businesses list). */
async function listMine(userId: string) {
  return prisma.provider.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    include: ownerInclude,
  });
}

/** Loads one owned business, enforcing ownership. */
async function getMineById(userId: string, id: string) {
  const provider = await prisma.provider.findUnique({ where: { id }, include: ownerInclude });
  if (!provider || provider.userId !== userId) throw ApiError.notFound('Business not found');
  return provider;
}

/** Updates an owned business. */
async function update(userId: string, id: string, input: UpdateProviderInput) {
  const existing = await getMineById(userId, id); // ownership check

  if (input.categoryId) {
    const category = await prisma.category.findUnique({ where: { id: input.categoryId } });
    if (!category) throw ApiError.badRequest('Invalid categoryId');
  }

  // Saral turned Cash on Delivery off for this business — only Saral can turn it back on.
  if (input.codEnabled === true && existing.codDisabledByAdmin) {
    throw ApiError.forbidden('Cash on Delivery has been turned off for this business by Saral. Contact support.');
  }

  const codChanged = input.codEnabled !== undefined && input.codEnabled !== existing.codEnabled;
  const partialPayChanged =
    input.partialPayEnabled !== undefined && input.partialPayEnabled !== existing.partialPayEnabled;

  // Address changed — re-place the business at the centre of its new PIN code / city, so
  // distance search finds it where it now is. A map pin the owner has just set or moved is
  // kept as it is. Note the edit forms send the business's OLD pin back unchanged with every
  // save, so "a pin was sent" is not enough: only a pin that differs from the stored one
  // counts. (Treating the old pin as new is why a changed PIN code never moved the business.)
  const addressChanged =
    (input.postalCode !== undefined && input.postalCode !== existing.postalCode) ||
    (input.city !== undefined && input.city !== existing.city) ||
    (input.state !== undefined && input.state !== existing.state);
  const differs = (sent: number | null | undefined, stored: number | null) =>
    sent != null && (stored == null || Math.abs(sent - stored) > 1e-7);
  const pinMoved =
    input.latitude != null &&
    input.longitude != null &&
    (differs(input.latitude, existing.latitude) || differs(input.longitude, existing.longitude));
  const coords =
    !pinMoved && (addressChanged || existing.latitude == null || existing.longitude == null)
      ? await guessCoords({
          postalCode: input.postalCode ?? existing.postalCode,
          city: input.city ?? existing.city,
          state: input.state ?? existing.state,
        })
      : null;

  if (addressChanged && !pinMoved) {
    if (coords) {
      logger.info(
        `[provider] ${id} address changed → re-placed at ${coords.latitude}, ${coords.longitude}`,
      );
    } else {
      logger.warn(
        `[provider] ${id} address changed but the new PIN/city could not be located — coordinates left as they were`,
      );
    }
  }

  const provider = await prisma.provider.update({
    where: { id },
    data: { ...input, ...(coords ?? {}) },
    include: ownerInclude,
  });

  // Flipping a business-wide switch resets every product/service under it to
  // match, so that's the "last state" a provider then individually overrides
  // per item — without this, toggling the business off would be silently
  // ignored by every item still carrying an older true/false of its own.
  if (codChanged || partialPayChanged) {
    await prisma.$transaction([
      ...(codChanged
        ? [prisma.product.updateMany({ where: { providerId: id }, data: { codEnabled: input.codEnabled } })]
        : []),
      ...(partialPayChanged
        ? [
            prisma.product.updateMany({
              where: { providerId: id },
              data: { partialPayEnabled: input.partialPayEnabled },
            }),
            prisma.service.updateMany({
              where: { providerId: id },
              data: { partialPayEnabled: input.partialPayEnabled },
            }),
          ]
        : []),
    ]);
  }

  return provider;
}

/** After a rejection: the owner has fixed what was asked and sends the business back for review. */
async function resubmit(userId: string, id: string) {
  const existing = await getMineById(userId, id);
  if (existing.approvalStatus !== 'REJECTED') {
    throw ApiError.badRequest('Only a business that was sent back can be resubmitted');
  }
  return prisma.provider.update({
    where: { id },
    data: { approvalStatus: 'PENDING', rejectionReason: null },
    include: ownerInclude,
  });
}

/** Most photos a business can have — matches setImages' validation (max 12). */
const MAX_BUSINESS_IMAGES = 12;

/** Append newly uploaded image URLs to an owned business's gallery. */
async function addImages(userId: string, id: string, urls: string[]) {
  const business = await getMineById(userId, id); // ownership check
  const room = MAX_BUSINESS_IMAGES - business.images.length;
  if (urls.length > room) {
    throw ApiError.badRequest(
      room > 0
        ? `You can add ${room} more photo${room === 1 ? '' : 's'} (up to ${MAX_BUSINESS_IMAGES} in total).`
        : `This business already has the maximum of ${MAX_BUSINESS_IMAGES} photos. Remove one to add another.`,
    );
  }
  return prisma.provider.update({
    where: { id },
    data: { images: { push: urls } },
    include: ownerInclude,
  });
}

/** Replace the gallery with a new ordered list (first = cover) — reorder/remove. */
async function setImages(userId: string, id: string, images: string[]) {
  await getMineById(userId, id); // ownership check
  return prisma.provider.update({ where: { id }, data: { images }, include: ownerInclude });
}

/**
 * Permanently delete an owned business and everything under it. Bookings have
 * no cascade from Provider, so remove them first (their reviews cascade off the
 * booking); deleting the provider then cascades services, hours and overrides.
 */
async function remove(userId: string, id: string) {
  await getMineById(userId, id); // ownership check
  await prisma.$transaction([
    prisma.booking.deleteMany({ where: { providerId: id } }),
    prisma.order.deleteMany({ where: { providerId: id } }),
    prisma.provider.delete({ where: { id } }),
  ]);
  return { id };
}

/** Replaces the weekly business hours for an owned business. */
async function setHours(userId: string, id: string, hours: BusinessHourInput[]) {
  await getMineById(userId, id); // ownership check
  await prisma.$transaction([
    prisma.businessHour.deleteMany({ where: { providerId: id } }),
    prisma.businessHour.createMany({
      data: hours.map((h) => ({
        providerId: id,
        dayOfWeek: h.dayOfWeek,
        isOpen: h.isOpen,
        openTime: h.openTime,
        closeTime: h.closeTime,
        breakStart: h.breakStart || null,
        breakEnd: h.breakEnd || null,
      })),
    }),
  ]);
  return getMineById(userId, id);
}

/** Date-specific hour overrides, optionally within an inclusive date range. */
async function listDateHours(userId: string, id: string, from?: string, to?: string) {
  await getMineById(userId, id); // ownership check
  const where: Prisma.BusinessDateHourWhereInput = { providerId: id };
  if (from || to) {
    where.date = {};
    if (from) where.date.gte = new Date(from);
    if (to) where.date.lte = new Date(to);
  }
  return prisma.businessDateHour.findMany({ where, orderBy: { date: 'asc' } });
}

/** Create or update the hours for one specific date. */
async function setDateHour(userId: string, id: string, input: DateHourInput) {
  await getMineById(userId, id); // ownership check
  const date = new Date(input.date);
  return prisma.businessDateHour.upsert({
    where: { providerId_date: { providerId: id, date } },
    create: {
      providerId: id,
      date,
      isOpen: input.isOpen,
      openTime: input.openTime,
      closeTime: input.closeTime,
    },
    update: { isOpen: input.isOpen, openTime: input.openTime, closeTime: input.closeTime },
  });
}

/** Remove a date override so the day falls back to the weekly hours. */
async function deleteDateHour(userId: string, id: string, date: string) {
  await getMineById(userId, id); // ownership check
  await prisma.businessDateHour.deleteMany({ where: { providerId: id, date: new Date(date) } });
  return { date };
}

export const providerService = {
  list,
  getById,
  create,
  listMine,
  getMineById,
  update,
  resubmit,
  remove,
  addImages,
  setImages,
  setHours,
  listDateHours,
  setDateHour,
  deleteDateHour,
};
