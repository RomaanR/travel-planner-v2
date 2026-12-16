// Read-only queries for the admin dashboard. Every loader takes the client, aggregates in the
// database and queries sequentially (createSectionRunner caps how many run at once). No `@/`
// imports, so `node --test` can drive them with a stand-in client.
//
// Only call these after the admin gate (see src/app/admin/*/page.tsx).
import type { PrismaClient } from "@prisma/client";
import {
  DAY_MS, TOMBSTONE_PREFIX, average, countActiveUsers, fillDays, latestDate, percent, summariseFeeds, utcDaysStart,
} from "./model.ts";
import { countingCharge, livePasses } from "../entitlements.ts";

export const TREND_DAYS = 30;
export const LOG_LIMIT = 200;
export const USERS_LIMIT = 50;

const createdSince = (since: Date | null) => (since ? { createdAt: { gte: since } } : {});

/** Signed-in, not a deleted account. */
const REAL_USER = { userId: { not: null }, NOT: { userId: { startsWith: TOMBSTONE_PREFIX } } };

// ─── Users ────────────────────────────────────────────────────────────────────

export async function loadUserTotals(db: PrismaClient, since: Date | null) {
  const total = await db.userProfile.count();
  const added = await db.userProfile.count({ where: createdSince(since) });
  const premium = await db.userProfile.count({ where: { isPremium: true } });
  return { total, added, premium };
}

export async function loadActiveUsers(db: PrismaClient, now: Date) {
  const recent = { createdAt: { gte: new Date(now.getTime() - 30 * DAY_MS) } };
  // One row per user with their latest activity — enough to count any window up to 30 days.
  const generations = await db.costLog.groupBy({ by: ["userId"], where: { ...recent, ...REAL_USER }, _max: { createdAt: true } });
  const trips = await db.trip.groupBy({ by: ["userId"], where: recent, _max: { createdAt: true } });
  return countActiveUsers(
    [...generations, ...trips].map((r) => ({ userId: r.userId, lastAt: r._max.createdAt })),
    now,
  );
}

/** Trip Passes sold and trips taken from paid plans. Balances themselves are derived per user, not stored. */
export async function loadTripStats(db: PrismaClient, now: Date) {
  const sold = await db.tripPass.count();
  const active = await db.tripPass.count({ where: { revokedAt: null, expiresAt: { gt: now } } });
  const revoked = await db.tripPass.count({ where: { revokedAt: { not: null } } });
  const passTrips = await db.tripCharge.count({ where: { source: "pass", ...countingCharge(now) } });
  const subscriptionTrips = await db.tripCharge.count({
    where: { source: "subscription", createdAt: { gte: utcDaysStart(now, 30) }, ...countingCharge(now) },
  });
  return { sold, active, revoked, passTrips, subscriptionTrips };
}

/** The newest accounts with their recent use. Ids only: names and emails are not in the database. */
export async function loadUsersTable(db: PrismaClient, now: Date) {
  const users = await db.userProfile.findMany({
    orderBy: { createdAt: "desc" },
    take: USERS_LIMIT,
    select: { id: true, createdAt: true, isPremium: true },
  });
  if (users.length === 0) return [];

  const mine = { userId: { in: users.map((u) => u.id) } };
  const recent = await db.costLog.groupBy({
    by: ["userId"],
    where: { ...mine, createdAt: { gte: utcDaysStart(now, 30) } },
    _count: { _all: true },
  });
  const generations = await db.costLog.groupBy({ by: ["userId"], where: mine, _max: { createdAt: true } });
  const trips = await db.trip.groupBy({ by: ["userId"], where: mine, _count: { _all: true }, _max: { createdAt: true } });
  const passes = await livePasses(db, users.map((u) => u.id), now);

  const recentBy = new Map(recent.map((r) => [r.userId, r._count._all]));
  const lastBy = new Map(generations.map((r) => [r.userId, r._max.createdAt]));
  const tripsBy = new Map(trips.map((r) => [r.userId, r]));

  return users.map((u) => ({
    ...u,
    generations30d: recentBy.get(u.id) ?? 0,
    savedTrips: tripsBy.get(u.id)?._count._all ?? 0,
    passTrips: passes.filter((p) => p.userId === u.id).reduce((n, p) => n + p.remaining, 0),
    lastActivity: latestDate(lastBy.get(u.id), tripsBy.get(u.id)?._max.createdAt),
  }));
}

// ─── Engagement ───────────────────────────────────────────────────────────────

/** Of the users who signed up in the window: how many generated, and how many of those saved a trip. */
export async function loadFunnel(db: PrismaClient, since: Date | null) {
  const [row] = await db.$queryRaw<{ signedUp: number; generated: number; saved: number; savedOnly: number }[]>`
    SELECT COUNT(*)::int AS "signedUp",
           COUNT(g."userId")::int AS "generated",
           COUNT(*) FILTER (WHERE g."userId" IS NOT NULL AND s."userId" IS NOT NULL)::int AS "saved",
           COUNT(*) FILTER (WHERE g."userId" IS NULL AND s."userId" IS NOT NULL)::int AS "savedOnly"
    FROM "UserProfile" u
    LEFT JOIN (SELECT DISTINCT "userId" FROM "CostLog" WHERE "success" AND "userId" IS NOT NULL) g ON g."userId" = u."id"
    LEFT JOIN (SELECT DISTINCT "userId" FROM "Trip") s ON s."userId" = u."id"
    WHERE u."createdAt" >= ${since ?? new Date(0)}::timestamptz AT TIME ZONE 'UTC'`;
  return row;
}

/** Who made the generation attempts: guests, signed-in users, or since-deleted accounts. */
export async function loadAudience(db: PrismaClient, since: Date | null) {
  const where = createdSince(since);
  const total = await db.costLog.count({ where });
  const guest = await db.costLog.count({ where: { ...where, userId: null } });
  const deleted = await db.costLog.count({ where: { ...where, userId: { startsWith: TOMBSTONE_PREFIX } } });
  const signedIn = total - guest - deleted;
  return { total, guest, signedIn, deleted, guestShare: percent(guest, total) };
}

export async function loadTopDestinations(db: PrismaClient, since: Date | null) {
  const generations = await db.costLog.groupBy({
    by: ["destination"],
    where: createdSince(since),
    _count: { _all: true },
    orderBy: { _count: { destination: "desc" } },
    take: 10,
  });
  const trips = await db.trip.groupBy({
    by: ["destination"],
    where: createdSince(since),
    _count: { _all: true },
    orderBy: { _count: { destination: "desc" } },
    take: 10,
  });
  const rows = (list: { destination: string; _count: { _all: number } }[]) =>
    list.map((r) => ({ destination: r.destination, count: r._count._all }));
  return { byGenerations: rows(generations), byTrips: rows(trips) };
}

export async function loadSavedTrips(db: PrismaClient, since: Date | null) {
  return db.trip.count({ where: createdSince(since) });
}

// ─── Trends (last 30 UTC days) ────────────────────────────────────────────────
// createdAt is a timestamp without time zone holding UTC, so to_char gives the UTC day. Raw-query
// Date parameters arrive as timestamptz: AT TIME ZONE 'UTC' keeps the database's own zone out of it.

export async function loadDailyGenerations(db: PrismaClient, now: Date) {
  const rows = await db.$queryRaw<{ day: string; ok: number; failed: number; cost: unknown }[]>`
    SELECT to_char("createdAt", 'YYYY-MM-DD') AS "day",
           COUNT(*) FILTER (WHERE "success")::int AS "ok",
           COUNT(*) FILTER (WHERE NOT "success")::int AS "failed",
           SUM("totalCost") AS "cost"
    FROM "CostLog"
    WHERE "createdAt" >= ${utcDaysStart(now, TREND_DAYS)}::timestamptz AT TIME ZONE 'UTC'
    GROUP BY 1`;
  return fillDays(rows.map((r) => ({ ...r, cost: Number(r.cost) })), now, TREND_DAYS, { ok: 0, failed: 0, cost: 0 });
}

export async function loadDailySignups(db: PrismaClient, now: Date) {
  const rows = await db.$queryRaw<{ day: string; count: number }[]>`
    SELECT to_char("createdAt", 'YYYY-MM-DD') AS "day", COUNT(*)::int AS "count"
    FROM "UserProfile"
    WHERE "createdAt" >= ${utcDaysStart(now, TREND_DAYS)}::timestamptz AT TIME ZONE 'UTC'
    GROUP BY 1`;
  return fillDays(rows, now, TREND_DAYS, { count: 0 });
}

// ─── Generations and cost ─────────────────────────────────────────────────────

/** Totals over every attempt, failed ones included (they cost money too). */
export async function loadGenerationStats(db: PrismaClient, since: Date | null) {
  const where = createdSince(since);
  const all = await db.costLog.aggregate({
    where,
    _sum: {
      totalCost: true, aiCost: true, googleCost: true, cacheHits: true, cacheMisses: true,
      inputTokens: true, outputTokens: true, thinkingTokens: true,
    },
    _count: { _all: true },
  });
  const succeeded = await db.costLog.count({ where: { ...where, success: true } });

  const count = all._count._all;
  const totalCost = Number(all._sum.totalCost ?? 0);
  const hits = all._sum.cacheHits ?? 0;
  return {
    count,
    succeeded,
    failed: count - succeeded,
    successRate: percent(succeeded, count),
    totalCost,
    modelCost: Number(all._sum.aiCost ?? 0),
    placesCost: Number(all._sum.googleCost ?? 0),
    averageCost: average(totalCost, count),
    cacheHitRate: percent(hits, hits + (all._sum.cacheMisses ?? 0)),
    inputTokens: all._sum.inputTokens ?? 0,
    outputTokens: all._sum.outputTokens ?? 0,
    thinkingTokens: all._sum.thinkingTokens ?? 0,
  };
}

export async function loadCostByModel(db: PrismaClient, since: Date | null) {
  const rows = await db.costLog.groupBy({
    by: ["model"],
    where: createdSince(since),
    _count: { _all: true },
    _sum: { totalCost: true },
  });
  return rows
    .map((r) => {
      const totalCost = Number(r._sum.totalCost ?? 0);
      return { model: r.model, count: r._count._all, totalCost, averageCost: average(totalCost, r._count._all) };
    })
    .sort((a, b) => b.count - a.count);
}

const LOG_FIELDS = {
  id: true, createdAt: true, destination: true, userId: true, model: true,
  inputTokens: true, outputTokens: true, thinkingTokens: true,
  aiCost: true, googleCost: true, totalCost: true,
  cacheHits: true, cacheMisses: true, success: true, errorType: true,
} as const;

async function findLogs(db: PrismaClient, since: Date | null, orderBy: { createdAt: "desc" } | { totalCost: "desc" }, take: number) {
  const rows = await db.costLog.findMany({ where: createdSince(since), orderBy, take, select: LOG_FIELDS });
  return rows.map((r) => ({ ...r, aiCost: Number(r.aiCost), googleCost: Number(r.googleCost), totalCost: Number(r.totalCost) }));
}

export const loadExpensiveGenerations = (db: PrismaClient, since: Date | null) => findLogs(db, since, { totalCost: "desc" }, 10);

export const loadGenerationLog = (db: PrismaClient, since: Date | null) => findLogs(db, since, { createdAt: "desc" }, LOG_LIMIT);

// ─── Revenue and billing ──────────────────────────────────────────────────────

const INVOICE_FIELDS = {
  id: true, userId: true, status: true, currency: true, amountDue: true,
  amountPaid: true, amountRefunded: true, paidAt: true, createdAt: true,
} as const;

/**
 * Paid invoices are filtered to the window by paidAt, Trip Passes by purchasedAt; both net of refunds.
 * Net revenue and margin are USD only (the only currency sold); other currencies are listed separately,
 * never added in.
 */
export async function loadRevenue(db: PrismaClient, since: Date | null) {
  const paidWhere = { status: "paid", ...(since ? { paidAt: { gte: since } } : {}) };
  const sums = { amountPaid: true, amountRefunded: true } as const;
  const paid = await db.invoice.groupBy({ by: ["currency"], where: paidWhere, _count: { _all: true }, _sum: sums });
  const passes = await db.tripPass.groupBy({
    by: ["currency"],
    where: since ? { purchasedAt: { gte: since } } : {},
    _count: { _all: true },
    _sum: sums,
  });
  const totals = new Map<string, { currency: string; count: number; net: number; refunded: number }>();
  for (const r of [...paid, ...passes]) {
    const row = totals.get(r.currency) ?? { currency: r.currency, count: 0, net: 0, refunded: 0 };
    row.count += r._count._all;
    row.net += (r._sum.amountPaid ?? 0) - (r._sum.amountRefunded ?? 0);
    row.refunded += r._sum.amountRefunded ?? 0;
    totals.set(r.currency, row);
  }
  const byCurrency = Array.from(totals.values());
  const cost = await db.costLog.aggregate({ where: createdSince(since), _sum: { totalCost: true } });

  const netUsd = (byCurrency.find((r) => r.currency.toLowerCase() === "usd")?.net ?? 0) / 100;
  const totalCost = Number(cost._sum.totalCost ?? 0);
  return {
    byCurrency,
    paidCount: paid.reduce((n, r) => n + r._count._all, 0),
    passCount: passes.reduce((n, r) => n + r._count._all, 0),
    netUsd,
    totalCost,
    grossProfit: netUsd - totalCost,
    margin: percent(netUsd - totalCost, netUsd),
    recentPaid: await db.invoice.findMany({ where: paidWhere, orderBy: { paidAt: "desc" }, take: 20, select: INVOICE_FIELDS }),
  };
}

/** Current state, not limited to the window. A failed payment leaves its invoice "open" in Stripe. */
export async function loadBilling(db: PrismaClient) {
  const subscriptions = await db.subscription.groupBy({ by: ["status"], _count: { _all: true } });
  const invoices = await db.invoice.groupBy({ by: ["status"], _count: { _all: true } });
  const unpaid = await db.invoice.findMany({
    where: { status: { in: ["open", "uncollectible"] } },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: INVOICE_FIELDS,
  });
  const disputes = await db.dispute.findMany({
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, amount: true, currency: true, reason: true, status: true, createdAt: true },
  });
  const disputeCount = await db.dispute.count();
  const byStatus = (rows: { status: string; _count: { _all: number } }[]) =>
    rows.map((r) => ({ status: r.status, count: r._count._all })).sort((a, b) => b.count - a.count);
  return { subscriptions: byStatus(subscriptions), invoices: byStatus(invoices), unpaid, disputes, disputeCount };
}

// ─── Support ──────────────────────────────────────────────────────────────────

export async function loadSupport(db: PrismaClient) {
  const open = await db.supportTicket.count({ where: { status: "open" } });
  const resolved = await db.supportTicket.count({ where: { status: "resolved" } });
  const latest = await db.supportTicket.findMany({
    where: { status: "open" },
    orderBy: { createdAt: "desc" },
    take: 20,
    select: { id: true, email: true, message: true, createdAt: true },
  });
  return { open, resolved, latest };
}

// ─── Content and operations ───────────────────────────────────────────────────

export async function loadNews(db: PrismaClient) {
  const published = await db.newsItem.count({ where: { status: "published" } });
  const hidden = await db.newsItem.count({ where: { status: "hidden" } });
  const latest = await db.newsItem.findMany({
    where: { status: "published" },
    orderBy: { publishedAt: "desc" },
    take: 8,
    select: { id: true, title: true, source: true, publishedAt: true },
  });
  return { published, hidden, latest };
}

/** A few hundred rows at most (one per feed), so it is read whole and summarised here. */
export async function loadFeeds(db: PrismaClient) {
  const rows = await db.newsFeedState.findMany({
    select: { feed: true, lastStatus: true, lastRunAt: true, lastSuccessAt: true, lastError: true },
  });
  return summariseFeeds(rows);
}

export async function loadAdvisoryChanges(db: PrismaClient, now: Date) {
  const recentCount = await db.advisoryChange.count({ where: { changedAt: { gte: new Date(now.getTime() - 30 * DAY_MS) } } });
  const latest = await db.advisoryChange.findMany({ orderBy: { changedAt: "desc" }, take: 15 });
  return { recentCount, latest };
}

export async function loadPlaceCache(db: PrismaClient) {
  const all = await db.placeCache.aggregate({ _count: { _all: true }, _min: { fetchedAt: true, updatedAt: true } });
  return { count: all._count._all, oldestFetch: all._min.fetchedAt, oldestUse: all._min.updatedAt };
}
