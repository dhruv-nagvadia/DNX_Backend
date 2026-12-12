# Deploy notes: what a `git push` does NOT do

Pushing code updates the code and the files in `public/` (photos). It does **not** change data
in the hosted database, Render's settings, Vercel's settings or the installed mobile apps.
After a push, check this list.

Hosted test setup: Vercel web → Render backend (`dnx-backend-yl5b.onrender.com`) → Neon Postgres.

## 1. Did I change the database structure? (`prisma/schema.prisma` or a new folder in `prisma/migrations/`)
Run the migrations on the hosted database. Without this, the new code crashes or fails on the missing tables.
```
cd backend
DATABASE_URL='<Neon address>' NODE_ENV=staging npx prisma migrate deploy
```
Check first with `npx prisma migrate status` (same `DATABASE_URL`). "Database schema is up to date!" means nothing to do.

## 2. Did I add or change categories, business types or their photos? (`prisma/taxonomy.ts`, `public/categories/`, `public/subcategories/`)
Photos ship with the push, but the database only links to them after the sync.
```
cd backend
DATABASE_URL='<Neon address>' NODE_ENV=staging npm run sync-taxonomy:staging
```
- It only adds. It never deletes, renames or reorders anything.
- Replacing a photo with the same filename needs no sync, only the push.
- A new photo filename (or a new category) needs the sync.
- Check: `https://dnx-backend-yl5b.onrender.com/api/v1/categories` should list every category.

## 3. Did I add a new environment variable? (`src/config/env.ts`)
Add it in Render's Environment tab (the `.env.*` files are not in git). Render restarts after saving.
- Payments: `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` for the webhook.
- Check: open `/health` on the hosted backend. `payments` should say `razorpay-test` (staging) or
  `razorpay-live` (production). `NOT-CONFIGURED` means the keys are missing, and online payments
  are refused on purpose.

## 4. Did I change the web app?
Vercel rebuilds on push. If `VITE_API_BASE_URL` is wrong or changed, fix it in Vercel's project settings and
redeploy. Then hard-refresh the site (Cmd+Shift+R).

## 5. Did I change a mobile app?
The installed app does not update by itself. Make a new build and install it:
```
cd mobile/customer-app        # or mobile/provider-app
npm run build:staging         # APK. Use bundle:staging for an AAB.
```
Dev, staging and production each have `build:<env>` and `bundle:<env>`. If you changed an `.env.*` file, rebuild too.
Fully close and reopen the app to clear its saved category list.

## 6. Running against the hosted database
- Port 5432 must be reachable. Some office networks block it, so use a phone hotspot if it times out.
- Pass the Neon address inline for one command, as above. Don't save it in a file and don't paste it in chat.
- If the address was ever shared, reset the password in Neon and update `DATABASE_URL` in Render.
- Never run `prisma db seed` on hosted or live data. It wipes bookings, providers and categories.

## 7. Production (when it exists)
Repeat sections 1 to 3 with the production database and `NODE_ENV=production`. It must use `rzp_live_` keys.
The server logs a warning at boot if production uses test keys.

## Current state (2026-12-12)
- Staging (Neon): 61 migrations applied. Categories synced: 40 categories, 522 business types.
  Hosted data matches local.
- Razorpay test keys are set on Render, and checkout opens.
- Not done yet: Firebase push (no credentials), Razorpay webhook secret, production database.
