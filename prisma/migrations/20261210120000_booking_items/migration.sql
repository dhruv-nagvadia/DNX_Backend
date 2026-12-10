-- A booking can now cover several services.
ALTER TABLE "Booking" ADD COLUMN "serviceLabel" TEXT;

CREATE TABLE "BookingItem" (
    "id" TEXT NOT NULL,
    "bookingId" TEXT NOT NULL,
    "serviceId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "priceMinor" INTEGER NOT NULL,
    "durationMin" INTEGER NOT NULL,

    CONSTRAINT "BookingItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "BookingItem_bookingId_idx" ON "BookingItem"("bookingId");
CREATE INDEX "BookingItem_serviceId_idx" ON "BookingItem"("serviceId");

ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_bookingId_fkey" FOREIGN KEY ("bookingId") REFERENCES "Booking"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "BookingItem" ADD CONSTRAINT "BookingItem_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "Service"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Existing bookings each become a one-item booking.
INSERT INTO "BookingItem" ("id", "bookingId", "serviceId", "name", "priceMinor", "durationMin")
SELECT md5(random()::text || clock_timestamp()::text || b."id"), b."id", b."serviceId", s."name", s."priceMinor", s."durationMin"
FROM "Booking" b JOIN "Service" s ON s."id" = b."serviceId";
