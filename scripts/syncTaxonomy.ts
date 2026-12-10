import { existsSync } from 'fs';
import path from 'path';
import { prisma } from '@/lib/prisma';
import { buildTaxonomy, slugify } from '../prisma/taxonomy';

/**
 * Additive taxonomy sync: creates any category / business type from
 * prisma/taxonomy.ts that the database doesn't have yet, and fills in a
 * missing card photo when one ships in public/. It NEVER deletes, renames,
 * re-orders (apart from keeping "Other" last) or deactivates anything — existing providers, bookings and the
 * admin's own edits are untouched, so it is safe on a live database
 * (unlike prisma/seed.ts, which wipes and rebuilds).
 *
 * Usage: npm run sync-taxonomy   (…:staging / …:production for those DBs)
 */
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const assetIfPresent = (dir: string, slug: string) =>
  existsSync(path.join(PUBLIC_DIR, dir, `${slug}.jpg`)) ? `/assets/${dir}/${slug}.jpg` : null;

async function main() {
  const taxonomy = buildTaxonomy();
  const maxOrder = await prisma.category.aggregate({ _max: { sortOrder: true } });
  let nextOrder = (maxOrder._max.sortOrder ?? 0) + 1;
  const isOther = (name: string) => /^other\b/i.test(name.trim());

  let newCategories = 0;
  let newSubs = 0;

  for (const cat of taxonomy) {
    let category = await prisma.category.findUnique({ where: { slug: cat.slug } });
    if (!category) {
      category = await prisma.category.create({
        data: {
          slug: cat.slug,
          name: cat.name,
          type: cat.type ?? 'SERVICE',
          sortOrder: nextOrder++,
          imageUrl: assetIfPresent('categories', cat.slug),
          bannerUrl: assetIfPresent('categories/banners', cat.slug),
        },
      });
      newCategories++;
      console.log(`+ category  ${cat.slug}`);
    } else {
      const data: { imageUrl?: string; bannerUrl?: string } = {};
      const image = assetIfPresent('categories', cat.slug);
      const banner = assetIfPresent('categories/banners', cat.slug);
      if (!category.imageUrl && image) data.imageUrl = image;
      if (!category.bannerUrl && banner) data.bannerUrl = banner;
      if (Object.keys(data).length) {
        await prisma.category.update({ where: { id: category.id }, data });
      }
    }

    const existing = await prisma.subcategory.findMany({
      where: { categoryId: category.id },
      select: { id: true, slug: true, imageUrl: true, name: true, sortOrder: true },
    });
    const bySlug = new Map(existing.map((s) => [s.slug, s]));

    for (let i = 0; i < cat.sub.length; i++) {
      const name = cat.sub[i];
      const slug = `${cat.slug}-${slugify(name)}`;
      const found = bySlug.get(slug);
      const image = assetIfPresent('subcategories', slug);
      if (!found) {
        // "Other" always goes after everything already in the category.
        const order = isOther(name)
          ? Math.max(i, ...existing.map((e) => e.sortOrder)) + 1
          : i + 1;
        await prisma.subcategory.create({
          data: { categoryId: category.id, slug, name, imageUrl: image, sortOrder: order },
        });
        newSubs++;
      } else if (!found.imageUrl && image) {
        await prisma.subcategory.update({ where: { id: found.id }, data: { imageUrl: image } });
      }
    }
  }

  // The catch-all "Other Services" category goes after every other category.
  const other = await prisma.category.findUnique({ where: { slug: 'other' } });
  if (other) {
    const top = await prisma.category.aggregate({ _max: { sortOrder: true } });
    if (other.sortOrder < (top._max.sortOrder ?? 0)) {
      await prisma.category.update({
        where: { id: other.id },
        data: { sortOrder: (top._max.sortOrder ?? 0) + 1 },
      });
      console.log('~ moved "Other Services" to the end');
    }
  }

  const [cats, subs] = await Promise.all([prisma.category.count(), prisma.subcategory.count()]);
  console.log(`Added ${newCategories} categories and ${newSubs} business types.`);
  console.log(`Database now has ${cats} categories and ${subs} business types.`);
}

main()
  .catch((err) => {
    console.error('Failed:', err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
