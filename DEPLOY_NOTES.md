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

## 7. Production checklist (mirror of what we did on staging)
Do these in order when the paid server and domain exist. Use the production database, `NODE_ENV=production`,
and the production values below. Never reuse staging secrets or the test Razorpay keys.

**A. Server and database**
1. Create the production Postgres database. Copy its address as `DATABASE_URL` (keep it out of git and chat).
2. Run the migrations: `DATABASE_URL='<prod address>' NODE_ENV=production npx prisma migrate deploy`.
   Expect all migrations to apply, including the two booking ones (`booking_items`, `booking_payment_hold`) and
   `business_approval` (every business that exists at that moment is marked approved, so nothing goes dark) and
   `uploaded_images` (the table that now holds uploaded photos).
3. Load the categories: `DATABASE_URL='<prod address>' NODE_ENV=production npm run sync-taxonomy:production`.
   Expect "Database now has 40 categories and 522 business types". Do NOT run `prisma db seed`.
4. Create the admin user: `npm run create-admin:production`.
5. Start with `npm run start:production` (`NODE_ENV=production`). Check that the server's `public/` folder has the
   photos (categories, subcategories); open one image URL from `/api/v1/categories` to confirm it loads.

**B. Environment variables on the production server** (the `.env.production` file is not in git)
- `NODE_ENV=production`, `PORT`, `DATABASE_URL`.
- `JWT_ACCESS_SECRET`, `JWT_REFRESH_SECRET`: new long random values, different from staging.
- `CORS_ORIGINS`: the real website address(es), comma separated.
- `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`: the **live** keys (`rzp_live_...`), after Razorpay KYC is done.
- `RAZORPAY_WEBHOOK_SECRET`: a new secret made up for the live webhook (see D).
- `RESEND_API_KEY` and `EMAIL_FROM`: real sender on your own domain, so booking emails and password-reset codes work.
- `FIREBASE_SERVICE_ACCOUNT_BASE64`: for push notifications (without it push is silently off).
- `SCHEDULER_ENABLED=true` on exactly one server instance.

**C. Check it is configured properly**
- Open `https://<api domain>/health`. It must say `"payments":"razorpay-live"`.
  `NOT-CONFIGURED` or `razorpay-test` means the keys are wrong. The server also logs a warning at boot if
  production uses test keys, so read the first lines of the log after every deploy.
- Open `/api/v1/categories`: 20 service categories, "Other Services" last, every one with an image.

**D. Razorpay (Live mode, not Test mode)**
1. Switch the dashboard to **Live mode** and generate live API keys.
2. Settings, then Webhooks, then add a webhook: URL `https://<api domain>/api/v1/payments/webhook`,
   event `payment.captured`, and a new secret. Put the same secret in `RAZORPAY_WEBHOOK_SECRET`.
3. Test with a small real payment and refund it. Then search the server log for `Razorpay webhook`. Expect
   `payment.captured ...` followed by `booking ... marked paid` (or `nothing to update` if the app confirmed first).
   `signature mismatch` means the two secrets differ.

**E. Website (Vercel or the server)**
- Set `VITE_API_BASE_URL` to the production API address, then redeploy and hard-refresh.
- Add the website address to `CORS_ORIGINS` on the server.

**F. Mobile apps** (both: customer and provider)
- Set `API_BASE_URL` in each app's `.env.production` to the production API address (https). The address is baked into
  the build, so a wrong one needs a rebuild.
- Build with `npm run build:production` (APK) or `npm run bundle:production` (AAB for Google Play).
- Sign with the upload keystore (`DNX_UPLOAD_*` gradle properties). Keep the keystore safe; losing it blocks updates.
- Add Firebase config files for push (Android `google-services.json`, iOS plist plus the APNs key).

**G. Behaviour we added on staging that production relies on (already in the code, just verify)**
- Online and partial payments hold the slot invisibly until the payment is confirmed. The app and the server both
  refuse a "simulated" payment on a hosted server. So a missing or wrong key shows an error and never confirms a booking.
- A business with no opening days is hidden from customers until the provider saves hours.
- **New businesses need admin approval.** A business added after the `business_approval` migration starts as
  "waiting for review" and stays hidden from customers until an admin approves it (Admin → Providers → "Waiting for
  approval", with a badge on the menu). Rejecting sends it back with a reason; the owner fixes it and resubmits. Make
  sure someone checks that queue, or new businesses will never go live. Editing an already-approved business does not
  need a new review.
- A service needs a price above 0 and a duration before it can be saved.
- Multi-service bookings, the new-booking badge, and the "Other" category sorted last.

**Photos (important when you move to a paid server and your own domain)**
- Uploaded photos (business gallery, product photos, profile pictures) are stored in the database table `UploadedImage`,
  not on the server's disk. A server's disk is wiped on every deploy, which used to break every uploaded photo.
- The database is fine for a launch, but it grows with every photo. When you have many businesses, move photos to
  object storage (Cloudflare R2, S3 or Cloudinary): only `src/lib/imageStore.ts` needs to change.
- A photo's saved link contains the server's address (`https://<api domain>/uploads/<id>`). If the API domain ever
  changes, run this once so old links keep working (replace both addresses):
  `UPDATE "Provider" SET images = ARRAY(SELECT replace(i, 'https://OLD-DOMAIN', 'https://NEW-DOMAIN') FROM unnest(images) i);`
  Do the same for `Product.images` / `Product.imageUrl` and `User.avatarUrl`.
- Photos uploaded before this change (on the Render test server) are gone for good: their links return 404. Those
  owners need to upload them again.

**H. After go-live**
- Reset any password or key that was ever pasted into chat (database, Razorpay, Unsplash, Pixabay).
- Keep a backup of the database before every migration.

## Current state (2026-12-12)
- Staging (Neon): 61 migrations applied. Categories synced: 40 categories, 522 business types.
  Hosted data matches local.
- **Not yet on Render/Neon:** the `business_approval` and `uploaded_images` migrations. Run `prisma migrate deploy`
  against Neon when this is pushed. The backend deploy alone fails without them (new columns, new table).
- Razorpay test keys and the test webhook are set on Render. Checkout opens, and the webhook was seen
  confirming a booking (`marked paid` in the log).
- Not done yet: Firebase push (no credentials), production server, domain and database.
