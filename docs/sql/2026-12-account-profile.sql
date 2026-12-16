-- Sign-up details and profile: one new table, additive only.
--
-- APPLY THIS BEFORE MERGING TO MAIN (a merge deploys automatically). Without the table, generation, billing and
-- sign-in keep working, but profiles cannot be saved or read ("Details temporarily unavailable" on /account).
-- The old code does not touch the table, so a rollback needs no SQL.
-- Safe to run more than once. Matches prisma/schema.prisma (checked with `prisma migrate diff`); the CHECK
-- constraint and row level security are SQL only.

BEGIN;

CREATE TABLE IF NOT EXISTS "AccountProfile" (
    "userId" TEXT NOT NULL,
    "firstName" TEXT NOT NULL,
    "lastName" TEXT NOT NULL,
    "username" TEXT NOT NULL,
    "usernameKey" TEXT NOT NULL,
    "phone" TEXT,
    "country" TEXT,
    "termsVersion" TEXT NOT NULL,
    "privacyVersion" TEXT NOT NULL,
    "termsAcceptedAt" TIMESTAMP(3) NOT NULL,
    "marketingOptIn" BOOLEAN NOT NULL DEFAULT false,
    "marketingConsentAt" TIMESTAMP(3),
    "marketingConsentVersion" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AccountProfile_pkey" PRIMARY KEY ("userId"),
    CONSTRAINT "AccountProfile_usernameKey_check" CHECK ("usernameKey" = lower("username"))
);

CREATE UNIQUE INDEX IF NOT EXISTS "AccountProfile_usernameKey_key" ON "AccountProfile"("usernameKey");

-- No policies: the public API roles get nothing. The app connects as the table owner, which bypasses RLS.
ALTER TABLE "AccountProfile" ENABLE ROW LEVEL SECURITY;

COMMIT;
