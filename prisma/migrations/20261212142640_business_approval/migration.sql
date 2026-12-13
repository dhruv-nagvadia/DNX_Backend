-- CreateEnum
CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- AlterEnum
ALTER TYPE "NotificationType" ADD VALUE 'BUSINESS_REVIEWED';

-- AlterTable
ALTER TABLE "Provider" ADD COLUMN     "approvalStatus" "ApprovalStatus" NOT NULL DEFAULT 'PENDING',
ADD COLUMN     "rejectionReason" TEXT,
ADD COLUMN     "reviewedAt" TIMESTAMP(3);

-- Every business that exists today was already live before this review step: keep it that way.
-- Only businesses added from now on start as PENDING.
UPDATE "Provider" SET "approvalStatus" = 'APPROVED', "isVerified" = true, "reviewedAt" = NOW();

-- CreateIndex
CREATE INDEX "Provider_approvalStatus_idx" ON "Provider"("approvalStatus");
