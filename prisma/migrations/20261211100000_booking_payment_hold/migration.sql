-- Slot hold while an ONLINE / PARTIAL booking is being paid for.
ALTER TABLE "Booking" ADD COLUMN "unpaidHold" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "holdExpiresAt" TIMESTAMP(3);
