// The daily cleanup (GET /api/cron/cleanup) as a list of independent jobs. Each job has its own try/catch
// and its own warning, so one that fails (a missing table, a timeout) never stops the others. No `@/`
// imports and the client is passed in, so `node --test` can drive it (scripts/test-cleanup-jobs.mjs).
import type { PrismaClient } from "@prisma/client";

export const PAGE_VIEW_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;

type Log = (name: string, fields: Record<string, unknown>, level?: "info" | "warn" | "error") => void;

export type CleanupCounts = {
  pageViewsDeleted: number | null;
  placeCacheDeleted: number | null;
  stripeEventsPruned: number | null;
  tombstonesCleared: number | null;
};

/** Runs every job in order; a failed job logs a warning and reports null for its count. */
export async function runCleanupJobs(db: PrismaClient, now: number, log: Log): Promise<CleanupCounts> {
  const job = async (name: string, work: () => Promise<number>): Promise<number | null> => {
    try {
      return await work();
    } catch (err) {
      // Name and code only: database error messages can quote row values.
      const { name: errorName, code } = (err ?? {}) as { name?: string; code?: string };
      log(`cron_cleanup_${name}_failed`, { errorName: errorName ?? "unknown", code }, "warn");
      return null;
    }
  };

  // Visit statistics (src/lib/pageview.ts) first: they grow fastest, and until docs/sql/2026-12-analytics.sql
  // is applied the table is missing.
  const pageViewsDeleted = await job("pageviews", async () =>
    (await db.pageView.deleteMany({ where: { createdAt: { lt: new Date(now - PAGE_VIEW_RETENTION_DAYS * DAY_MS) } } })).count);

  const placeCacheDeleted = await job("placecache", async () =>
    (await db.placeCache.deleteMany({ where: { updatedAt: { lt: new Date(now - 90 * DAY_MS) } } })).count);

  // Stripe retries a webhook for at most 3 days, so idempotency rows older than
  // 30 days can never match a redelivery.
  const stripeEventsPruned = await job("stripe_events", async () =>
    (await db.stripeEvent.deleteMany({ where: { processedAt: { lt: new Date(now - 30 * DAY_MS) } } })).count);

  // Deleted accounts leave their cost logs under a hashed-email tombstone ("tomb:...") for the
  // 30-day free-credit window (src/lib/freeCredits.ts). Past 31 days they are made anonymous.
  const tombstonesCleared = await job("tombstones", async () =>
    (await db.costLog.updateMany({
      where: { userId: { startsWith: "tomb:" }, createdAt: { lt: new Date(now - 31 * DAY_MS) } },
      data:  { userId: null },
    })).count);

  return { pageViewsDeleted, placeCacheDeleted, stripeEventsPruned, tombstonesCleared };
}
