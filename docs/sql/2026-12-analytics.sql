-- First-party visitor analytics (/admin/traffic): one new table, additive only.
--
-- APPLY THIS BEFORE MERGING TO MAIN (a merge deploys automatically). Without the table nothing breaks: page views are
-- dropped silently, /admin/traffic shows "could not be loaded" for its sections, and the daily cleanup logs one warning
-- for the table. The old code does not touch the table, so a rollback needs no SQL.
-- Safe to run more than once. Matches prisma/schema.prisma (checked with `prisma migrate diff`); row level security is
-- SQL only. Rows older than 90 days are deleted by /api/cron/cleanup.

BEGIN;

CREATE TABLE IF NOT EXISTS "PageView" (
    "id" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "day" DATE NOT NULL,
    "path" TEXT NOT NULL,
    "country" TEXT NOT NULL DEFAULT 'XX',
    "device" TEXT NOT NULL,
    "browser" TEXT NOT NULL,
    "os" TEXT NOT NULL,
    "referrerHost" TEXT,
    "utmSource" TEXT,
    "utmMedium" TEXT,
    "utmCampaign" TEXT,
    "visitorHash" TEXT NOT NULL,

    CONSTRAINT "PageView_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PageView_createdAt_idx" ON "PageView"("createdAt");

CREATE INDEX IF NOT EXISTS "PageView_day_country_idx" ON "PageView"("day", "country");

CREATE INDEX IF NOT EXISTS "PageView_day_path_idx" ON "PageView"("day", "path");

-- No policies: the public API roles get nothing. The app connects as the table owner, which bypasses RLS.
ALTER TABLE "PageView" ENABLE ROW LEVEL SECURITY;

COMMIT;
