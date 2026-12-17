// Read-only queries for /admin/traffic over the PageView table. Aggregation happens in the database, every
// value is a bound parameter (no SQL is built from strings), and the loaders query one after the other
// (createSectionRunner caps how many run at once). No `@/` imports, so `node --test` can drive them with
// a stand-in client.
//
// Visitors are counted per day: the visitor hash changes every UTC day, so COUNT(DISTINCT "visitorHash")
// over several days adds up each day's unique visitors. Only call these after the admin gate.
import type { PrismaClient } from "@prisma/client";
import { utcDayKey, utcDaysStart } from "./model.ts";
import { fillDays, type RangeWindow } from "./trafficModel.ts";

export const LIVE_WINDOW_MS = 5 * 60 * 1000;
export const TOP_ROWS = 10;
/** The daily chart shows at least a week, so "Today" is not a single bar. */
export const MIN_CHART_DAYS = 7;

const startOf = (day: string) => new Date(`${day}T00:00:00.000Z`);

export type Totals = { views: number; visitors: number };

/** Views and unique visitors of the range and of the period before it, plus visitors in the last five minutes. */
export async function loadTrafficTotals(db: PrismaClient, win: RangeWindow, now: Date) {
  const [row] = await db.$queryRaw<{ views: number; visitors: number; prevViews: number; prevVisitors: number }[]>`
    SELECT COUNT(*) FILTER (WHERE "day" >= ${win.start}::date)::int AS "views",
           COUNT(DISTINCT "visitorHash") FILTER (WHERE "day" >= ${win.start}::date)::int AS "visitors",
           COUNT(*) FILTER (WHERE "day" < ${win.start}::date)::int AS "prevViews",
           COUNT(DISTINCT "visitorHash") FILTER (WHERE "day" < ${win.start}::date)::int AS "prevVisitors"
    FROM "PageView"
    WHERE "day" >= ${win.prevStart}::date AND "day" < ${win.end}::date`;
  // createdAt is a timestamp without time zone holding UTC; AT TIME ZONE 'UTC' keeps the database's own zone out of it.
  const [live] = await db.$queryRaw<{ live: number }[]>`
    SELECT COUNT(DISTINCT "visitorHash")::int AS "live"
    FROM "PageView"
    WHERE "createdAt" >= ${new Date(now.getTime() - LIVE_WINDOW_MS)}::timestamptz AT TIME ZONE 'UTC'`;
  return {
    current: { views: row.views, visitors: row.visitors } as Totals,
    previous: { views: row.prevViews, visitors: row.prevVisitors } as Totals,
    live: live.live,
  };
}

/** Sign-ups and saved trips in the range and in the period before it. */
export async function loadConversions(db: PrismaClient, win: RangeWindow) {
  const between = (from: string, to: string) => ({ createdAt: { gte: startOf(from), lt: startOf(to) } });
  const signups = await db.accountProfile.count({ where: between(win.start, win.end) });
  const prevSignups = await db.accountProfile.count({ where: between(win.prevStart, win.prevEnd) });
  const trips = await db.trip.count({ where: between(win.start, win.end) });
  const prevTrips = await db.trip.count({ where: between(win.prevStart, win.prevEnd) });
  return { signups, prevSignups, trips, prevTrips };
}

/** One row per UTC day ending today, oldest first, with zeros for quiet days. */
export async function loadDailyTraffic(db: PrismaClient, win: RangeWindow, now: Date) {
  const days = Math.max(win.days, MIN_CHART_DAYS);
  const rows = await db.$queryRaw<{ day: string; views: number; visitors: number }[]>`
    SELECT to_char("day", 'YYYY-MM-DD') AS "day",
           COUNT(*)::int AS "views",
           COUNT(DISTINCT "visitorHash")::int AS "visitors"
    FROM "PageView"
    WHERE "day" >= ${utcDayKey(utcDaysStart(now, days))}::date AND "day" < ${win.end}::date
    GROUP BY "day"`;
  return fillDays(rows, now, days, { views: 0, visitors: 0 });
}

export type BreakdownRow = { label: string; views: number; visitors: number };

export type Breakdowns = {
  countries: BreakdownRow[];
  pages: BreakdownRow[];
  devices: BreakdownRow[];
  browsers: BreakdownRow[];
  systems: BreakdownRow[];
};

/** Top rows per dimension by visitors, then views. One round trip for all five. */
export async function loadBreakdowns(db: PrismaClient, win: RangeWindow): Promise<Breakdowns> {
  const rows = await db.$queryRaw<(BreakdownRow & { dim: string })[]>`
    (SELECT 'country' AS "dim", "country" AS "label", COUNT(*)::int AS "views", COUNT(DISTINCT "visitorHash")::int AS "visitors"
     FROM "PageView" WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
     GROUP BY "country" ORDER BY 4 DESC, 3 DESC, 2 LIMIT ${TOP_ROWS})
    UNION ALL
    (SELECT 'page', "path", COUNT(*)::int, COUNT(DISTINCT "visitorHash")::int
     FROM "PageView" WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
     GROUP BY "path" ORDER BY 4 DESC, 3 DESC, 2 LIMIT ${TOP_ROWS})
    UNION ALL
    (SELECT 'device', "device", COUNT(*)::int, COUNT(DISTINCT "visitorHash")::int
     FROM "PageView" WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
     GROUP BY "device" ORDER BY 4 DESC, 3 DESC, 2 LIMIT ${TOP_ROWS})
    UNION ALL
    (SELECT 'browser', "browser", COUNT(*)::int, COUNT(DISTINCT "visitorHash")::int
     FROM "PageView" WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
     GROUP BY "browser" ORDER BY 4 DESC, 3 DESC, 2 LIMIT ${TOP_ROWS})
    UNION ALL
    (SELECT 'os', "os", COUNT(*)::int, COUNT(DISTINCT "visitorHash")::int
     FROM "PageView" WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
     GROUP BY "os" ORDER BY 4 DESC, 3 DESC, 2 LIMIT ${TOP_ROWS})`;
  const of = (dim: string) => rows.filter((r) => r.dim === dim).map(({ label, views, visitors }) => ({ label, views, visitors }));
  return { countries: of("country"), pages: of("page"), devices: of("device"), browsers: of("browser"), systems: of("os") };
}

export type SourceRow = { label: string; visitors: number };

/**
 * Where visitors came from, by the first view of each visitor's day: the utm_source if the link had one,
 * else the referring site, else "Direct" (typed, bookmarked, or the referrer was hidden). Later views of a
 * visit are internal navigation and say nothing about the source. Campaigns lists the tagged visits as
 * "source / medium / campaign".
 */
export async function loadSources(db: PrismaClient, win: RangeWindow) {
  const sources = await db.$queryRaw<SourceRow[]>`
    SELECT "label", COUNT(*)::int AS "visitors"
    FROM (
      SELECT DISTINCT ON ("visitorHash") COALESCE("utmSource", "referrerHost", 'Direct') AS "label"
      FROM "PageView"
      WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
      ORDER BY "visitorHash", "createdAt"
    ) AS "first"
    GROUP BY "label" ORDER BY 2 DESC, 1 LIMIT ${TOP_ROWS}`;
  const campaigns = await db.$queryRaw<SourceRow[]>`
    SELECT "label", COUNT(*)::int AS "visitors"
    FROM (
      SELECT DISTINCT ON ("visitorHash") concat_ws(' / ', "utmSource", "utmMedium", "utmCampaign") AS "label"
      FROM "PageView"
      WHERE "day" >= ${win.start}::date AND "day" < ${win.end}::date
        AND ("utmSource" IS NOT NULL OR "utmMedium" IS NOT NULL OR "utmCampaign" IS NOT NULL)
      ORDER BY "visitorHash", "createdAt"
    ) AS "first"
    GROUP BY "label" ORDER BY 2 DESC, 1 LIMIT ${TOP_ROWS}`;
  return { sources, campaigns };
}
