-- Pricing tiers (Free, Trip Pass, Monthly, Annual): additive schema change.
--
-- APPLY THIS BEFORE MERGING TO MAIN (a merge deploys automatically). The new code writes CostLog."chargedTo" and reads the new
-- tables on every signed-in generation; without them generation and the balance pages fail.
-- The old code keeps working with the new columns and tables in place, so a rollback needs no SQL.
-- Safe to run more than once. Matches prisma/schema.prisma (checked with `prisma migrate diff`).

BEGIN;

ALTER TABLE "CostLog" ADD COLUMN IF NOT EXISTS "chargedTo" TEXT;

ALTER TABLE "Subscription" ADD COLUMN IF NOT EXISTS "interval" TEXT;

CREATE TABLE IF NOT EXISTS "TripPass" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "trips" INTEGER NOT NULL,
    "amountPaid" INTEGER NOT NULL,
    "amountRefunded" INTEGER NOT NULL DEFAULT 0,
    "currency" TEXT NOT NULL,
    "purchasedAt" TIMESTAMP(3) NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "revokedReason" TEXT,

    CONSTRAINT "TripPass_pkey" PRIMARY KEY ("id")
);

CREATE TABLE IF NOT EXISTS "TripCharge" (
    "requestId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "passId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "committedAt" TIMESTAMP(3),
    "releasedAt" TIMESTAMP(3),

    CONSTRAINT "TripCharge_pkey" PRIMARY KEY ("requestId")
);

CREATE INDEX IF NOT EXISTS "TripPass_userId_expiresAt_idx" ON "TripPass"("userId", "expiresAt");

CREATE INDEX IF NOT EXISTS "TripCharge_userId_source_createdAt_idx" ON "TripCharge"("userId", "source", "createdAt");

CREATE INDEX IF NOT EXISTS "TripCharge_passId_idx" ON "TripCharge"("passId");

-- No policies: the public API roles get nothing. The app connects as the table owner, which bypasses RLS.
ALTER TABLE "TripPass" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "TripCharge" ENABLE ROW LEVEL SECURITY;

COMMIT;

-- OPTIONAL clean start (run once, by hand, only if wanted). Without it, successful generations from the
-- last 30 days count against the new single free trip. Never run it again after the new code is live:
-- it would also wipe the free trips people have used since then.
--
-- UPDATE "CostLog" SET "chargedTo"='legacy' WHERE "success" AND "userId" IS NOT NULL;
