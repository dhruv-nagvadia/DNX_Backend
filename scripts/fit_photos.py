"""Fit photos to 900x600 (3:2, centre crop) and drop them into public/subcategories.

Usage:
  python3 backend/scripts/fit_photos.py /path/to/folder                 # business types
  python3 backend/scripts/fit_photos.py /path/to/folder categories      # main categories (900x675)
A photo named <slug>.* replaces/creates public/subcategories/<slug>.jpg (or public/categories/<slug>.jpg).
In business-type mode unknown slugs are skipped; category mode accepts the slugs in NEW_CATEGORIES.
After copying, run `npm run sync-taxonomy` (in backend/) so categories without an image get linked.
"""
import os
import sys
from PIL import Image

NEW_CATEGORIES = {'repair', 'construction', 'it-digital', 'pet-services', 'travel', 'rentals',
                  'cleaning', 'spiritual', 'childcare', 'agri-services', 'sports-store', 'baby-kids',
                  'building-materials', 'religious-store', 'industrial', 'agri-store', 'beauty-store',
                  'local-market'}
here = os.path.dirname(os.path.abspath(__file__))
src = sys.argv[1] if len(sys.argv) > 1 else ''
categories = len(sys.argv) > 2 and sys.argv[2] == 'categories'
W, H = (900, 675) if categories else (900, 600)
dst = os.path.join(here, '..', 'public', 'categories' if categories else 'subcategories')
if not os.path.isdir(src):
    sys.exit('Give the folder that holds the photos.')

done = skipped = 0
for name in sorted(os.listdir(src)):
    slug, ext = os.path.splitext(name)
    if ext.lower() not in ('.jpg', '.jpeg', '.png', '.webp'):
        continue
    out = os.path.join(dst, slug + '.jpg')
    if not (os.path.exists(out) or (categories and slug in NEW_CATEGORIES)):
        print('skip (unknown slug):', name)
        skipped += 1
        continue
    im = Image.open(os.path.join(src, name)).convert('RGB')
    scale = max(W / im.width, H / im.height)
    im = im.resize((round(im.width * scale), round(im.height * scale)), Image.LANCZOS)
    left, top = (im.width - W) // 2, (im.height - H) // 2
    im.crop((left, top, left + W, top + H)).save(out, quality=86, optimize=True)
    done += 1
print(f'{done} replaced, {skipped} skipped')
