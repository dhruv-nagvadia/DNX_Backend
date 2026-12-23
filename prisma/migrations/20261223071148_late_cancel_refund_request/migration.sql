-- CreateEnum
CREATE TYPE "RefundRequestStatus" AS ENUM ('REQUESTED', 'APPROVED', 'DECLINED');

-- AlterTable
ALTER TABLE "Booking" ADD COLUMN     "refundDecidedAt" TIMESTAMP(3),
ADD COLUMN     "refundDeclineReason" TEXT,
ADD COLUMN     "refundRequestStatus" "RefundRequestStatus",
ADD COLUMN     "refundRequestedAt" TIMESTAMP(3);
