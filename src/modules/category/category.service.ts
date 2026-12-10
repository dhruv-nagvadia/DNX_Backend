import { prisma } from '@/lib/prisma';
import { ApiError } from '@/utils/ApiError';

/** "Other…" entries (the catch-all category, and each category's "Other" type) always sit last. */
const isOther = (name: string) => /^other\b/i.test(name.trim());
function sortOtherLast<T extends { name: string }>(items: T[]): T[] {
  // Array.prototype.sort is stable, so everything else keeps its configured order.
  return [...items].sort((a, b) => Number(isOther(a.name)) - Number(isOther(b.name)));
}

async function list() {
  const categories = await prisma.category.findMany({
    // SERVICES-ONLY: STORE categories hidden for launch — uncomment the line below and remove the next line to re-enable.
    // where: { isActive: true },
    where: { isActive: true, type: 'SERVICE' },
    orderBy: { sortOrder: 'asc' },
    include: {
      subcategories: {
        where: { isActive: true },
        orderBy: { sortOrder: 'asc' },
      },
    },
  });
  return sortOtherLast(categories).map((c) => ({
    ...c,
    subcategories: sortOtherLast(c.subcategories),
  }));
}

async function getBySlug(slug: string) {
  const category = await prisma.category.findUnique({
    where: { slug },
    include: { subcategories: { where: { isActive: true }, orderBy: { sortOrder: 'asc' } } },
  });
  if (!category) throw ApiError.notFound('Category not found');
  return { ...category, subcategories: sortOtherLast(category.subcategories) };
}

export const categoryService = { list, getBySlug };
