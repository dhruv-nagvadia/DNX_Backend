import 'dotenv/config';
import { existsSync } from 'fs';
import path from 'path';
import { PrismaClient } from '@prisma/client';
import { buildTaxonomy, slugify } from './taxonomy';

const prisma = new PrismaClient();

/** "/assets/<dir>/<slug>.jpg" when that photo ships in public/, else null. */
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const assetIfPresent = (dir: string, slug: string) =>
  existsSync(path.join(PUBLIC_DIR, dir, `${slug}.jpg`)) ? `/assets/${dir}/${slug}.jpg` : null;

async function main() {
  // Clean reset of the taxonomy + businesses (users are kept).
  await prisma.booking.deleteMany();
  await prisma.provider.deleteMany(); // cascades services
  await prisma.subcategory.deleteMany();
  await prisma.category.deleteMany();

  const taxonomy = buildTaxonomy();
  let catOrder = 1;
  for (const cat of taxonomy) {
    const category = await prisma.category.create({
      data: {
        slug: cat.slug,
        name: cat.name,
        sortOrder: catOrder++,
        type: cat.type ?? 'SERVICE',
        imageUrl: assetIfPresent('categories', cat.slug),
        bannerUrl: assetIfPresent('categories/banners', cat.slug),
      },
    });

    await prisma.subcategory.createMany({
      data: cat.sub.map((name, i) => {
        const slug = `${cat.slug}-${slugify(name)}`;
        return {
          categoryId: category.id,
          slug,
          name,
          imageUrl: assetIfPresent('subcategories', slug),
          sortOrder: i + 1,
        };
      }),
    });
  }

  const catCount = taxonomy.length;
  const subCount = taxonomy.reduce((n, c) => n + c.sub.length, 0);
  console.log(`Seeded ${catCount} categories and ${subCount} business types`);
}

main()
  .catch((e) => {
    console.error(e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
