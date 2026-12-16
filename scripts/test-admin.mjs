// Admin dashboard: its pure logic (src/lib/admin/model.ts), the loaders driven with a stand-in Prisma
// client (queries.ts; no database), and the guards around every admin route.
// Run: node --test scripts/test-admin.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  average, countActiveUsers, createSectionRunner, excerpt, fillDays, formatMinor, formatPercent, formatUsd,
  funnelSteps, isRealUserId, parsePeriod, percent, periodStart, summariseFeeds, utcDayKey, utcDaysStart,
} from "../src/lib/admin/model.ts";
import {
  loadActiveUsers, loadAudience, loadDailyGenerations, loadDailySignups, loadFunnel, loadGenerationStats, loadRevenue, loadTripStats,
  loadUsersTable,
} from "../src/lib/admin/queries.ts";
import robots from "../src/app/robots.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NOW = new Date("2026-03-15T12:00:00.000Z");
const ago = (hours) => new Date(NOW.getTime() - hours * 3_600_000);

// ─── Period ───────────────────────────────────────────────────────────────────

test("parsePeriod: the three values, and 30 days for anything else", () => {
  assert.equal(parsePeriod("7d"), "7d");
  assert.equal(parsePeriod("30d"), "30d");
  assert.equal(parsePeriod("all"), "all");
  for (const bad of [undefined, "", "90d", "ALL", ["7d", "all"], "7d;drop"]) assert.equal(parsePeriod(bad), "30d", String(bad));
});

test("periodStart: whole UTC days including today, so totals match the daily charts; none for all time", () => {
  assert.equal(periodStart("7d", NOW).toISOString(), "2026-03-09T00:00:00.000Z");
  assert.equal(periodStart("30d", NOW).toISOString(), "2026-02-14T00:00:00.000Z");
  assert.equal(periodStart("all", NOW), null);
});

// ─── Active users ─────────────────────────────────────────────────────────────

test("isRealUserId: rejects guests (null) and deleted accounts (tomb:)", () => {
  assert.equal(isRealUserId("abc"), true);
  for (const id of [null, undefined, "", "tomb:9f8e"]) assert.equal(isRealUserId(id), false, String(id));
});

test("countActiveUsers: distinct real users per window", () => {
  const rows = [
    { userId: "a", lastAt: ago(1) },
    { userId: "a", lastAt: ago(2) },         // same user twice
    { userId: "b", lastAt: ago(3 * 24) },
    { userId: "c", lastAt: ago(20 * 24) },
    { userId: "d", lastAt: ago(31 * 24) },   // outside every window
    { userId: null, lastAt: ago(1) },
    { userId: "tomb:123", lastAt: ago(1) },
    { userId: "e", lastAt: null },
  ];
  assert.deepEqual(countActiveUsers(rows, NOW), { dau: 1, wau: 2, mau: 3 });
  assert.deepEqual(countActiveUsers([], NOW), { dau: 0, wau: 0, mau: 0 });
});

test("loadActiveUsers: a trip alone counts, a user in both sources counts once, guests and tombstones do not", async () => {
  const wheres = [];
  const source = (rows) => ({
    groupBy: async ({ where }) => {
      wheres.push(where);
      return rows.map(([userId, lastAt]) => ({ userId, _max: { createdAt: lastAt } }));
    },
  });
  const db = {
    costLog: source([["a", ago(1)], ["tomb:1", ago(1)], [null, ago(1)]]),
    trip: source([["a", ago(2)], ["b", ago(48)]]),
  };
  assert.deepEqual(await loadActiveUsers(db, NOW), { dau: 1, wau: 2, mau: 2 });
  for (const where of wheres) assert.equal(where.createdAt.gte.getTime(), ago(30 * 24).getTime(), "bounded to 30 days");
});

// ─── Daily buckets ────────────────────────────────────────────────────────────

test("utcDayKey splits on midnight UTC", () => {
  assert.equal(utcDayKey(new Date("2026-03-14T23:59:59.999Z")), "2026-03-14");
  assert.equal(utcDayKey(new Date("2026-03-15T00:00:00.000Z")), "2026-03-15");
  assert.equal(utcDayKey(new Date("2026-03-15T01:00:00+02:00")), "2026-03-14");
});

test("fillDays: every day in order, gaps filled, month and year boundaries crossed, out-of-range rows dropped", () => {
  const rows = [{ day: "2026-03-01", n: 5 }, { day: "2026-03-03", n: 2 }, { day: "2026-02-01", n: 9 }];
  assert.deepEqual(fillDays(rows, new Date("2026-03-03T00:00:00Z"), 4, { n: 0 }), [
    { day: "2026-02-28", n: 0 },
    { day: "2026-03-01", n: 5 },
    { day: "2026-03-02", n: 0 },
    { day: "2026-03-03", n: 2 },
  ]);
  assert.deepEqual(
    fillDays([], new Date("2027-01-01T23:59:59Z"), 2, { n: 0 }).map((d) => d.day),
    ["2026-12-31", "2027-01-01"],
  );
});

test("daily loaders query from midnight of the first day and return 30 filled days", async () => {
  const froms = [];
  const sql = [];
  const db = (rows) => ({ $queryRaw: async (strings, ...values) => { sql.push(strings); froms.push(values[0]); return rows; } });

  const generations = await loadDailyGenerations(db([{ day: "2026-03-15", ok: 2, failed: 1, cost: "0.250000" }]), NOW);
  assert.equal(generations.length, 30);
  assert.deepEqual(generations.at(-1), { day: "2026-03-15", ok: 2, failed: 1, cost: 0.25 });
  assert.deepEqual(generations[0], { day: "2026-02-14", ok: 0, failed: 0, cost: 0 });

  const signups = await loadDailySignups(db([]), NOW);
  assert.equal(signups.length, 30);
  assert.ok(signups.every((d) => d.count === 0));

  assert.equal(utcDaysStart(NOW, 30).toISOString(), "2026-02-14T00:00:00.000Z");
  assert.deepEqual(froms.map((d) => d.toISOString()), ["2026-02-14T00:00:00.000Z", "2026-02-14T00:00:00.000Z"]);
  // The date parameter is timestamptz; without this the database session's time zone would shift the window.
  for (const strings of sql) assert.match(strings[1], /^::timestamptz AT TIME ZONE 'UTC'/);
});

// ─── Rates, averages, funnel ──────────────────────────────────────────────────

test("percent and average: null, shown as a dash, when there is nothing to divide by", () => {
  assert.equal(percent(0, 0), null);
  assert.equal(percent(1, 4), 25);
  assert.equal(percent(0, 4), 0);
  assert.equal(average(0, 0), null);
  assert.equal(average(3, 2), 1.5);
  assert.equal(formatPercent(null), "—");
  assert.equal(formatPercent(66.666), "66.7%");
});

const statsDb = (sum, count, succeeded) => ({
  costLog: {
    aggregate: async () => ({ _sum: sum, _count: { _all: count } }),
    count: async () => succeeded,
  },
});

test("loadGenerationStats with zero rows: zero totals and no invented rates", async () => {
  const none = Object.fromEntries(
    ["totalCost", "aiCost", "googleCost", "cacheHits", "cacheMisses", "inputTokens", "outputTokens", "thinkingTokens"].map((k) => [k, null]),
  );
  const s = await loadGenerationStats(statsDb(none, 0, 0), null);
  assert.equal(s.count, 0);
  assert.equal(s.totalCost, 0);
  assert.equal(s.successRate, null);
  assert.equal(s.averageCost, null);
  assert.equal(s.cacheHitRate, null);
});

test("loadGenerationStats: success rate, average over every attempt, cache hit rate, Decimal conversion", async () => {
  const decimal = (s) => ({ toString: () => s, valueOf: () => s }); // how Prisma's Decimal converts
  const s = await loadGenerationStats(
    statsDb({ totalCost: decimal("1.000000"), aiCost: decimal("0.800000"), googleCost: decimal("0.200000"), cacheHits: 3, cacheMisses: 1 }, 4, 3),
    null,
  );
  assert.equal(s.failed, 1);
  assert.equal(s.successRate, 75);
  assert.equal(s.averageCost, 0.25);
  assert.equal(s.cacheHitRate, 75);
  assert.equal(s.totalCost + s.modelCost + s.placesCost, 2);
});

test("funnelSteps: counts with share of sign-ups and of the step above", () => {
  const steps = funnelSteps({ signedUp: 10, generated: 4, saved: 1 });
  assert.deepEqual(steps.map((s) => s.count), [10, 4, 1]);
  assert.deepEqual(steps.map((s) => s.ofSignups), [100, 40, 10]);
  assert.deepEqual(steps.map((s) => s.ofPrevious), [100, 40, 25]);
  assert.deepEqual(funnelSteps({ signedUp: 0, generated: 0, saved: 0 }).map((s) => s.ofSignups), [null, null, null]);
});

test("loadAudience: deleted accounts are neither guests nor signed-in users", async () => {
  const db = {
    costLog: {
      count: async ({ where }) => (where.userId === undefined ? 10 : where.userId === null ? 6 : where.userId.startsWith === "tomb:" ? 1 : -1),
    },
  };
  assert.deepEqual(await loadAudience(db, null), { total: 10, guest: 6, signedIn: 3, deleted: 1, guestShare: 60 });
});

test("loadUsersTable: per-user counts and last activity from whichever source is newer", async () => {
  let recentFrom;
  const user = (id) => ({ id, createdAt: ago(500), isPremium: false });
  const db = {
    userProfile: { findMany: async () => [user("a"), user("b")] },
    costLog: {
      groupBy: async ({ _count, where }) => {
        if (!_count) return [{ userId: "a", _max: { createdAt: ago(10) } }];
        recentFrom = where.createdAt.gte.toISOString();
        return [{ userId: "a", _count: { _all: 2 } }];
      },
    },
    trip: { groupBy: async () => [{ userId: "a", _count: { _all: 1 }, _max: { createdAt: ago(5) } }] },
    tripPass: { findMany: async () => [{ id: "p1", userId: "a", trips: 2 }, { id: "p2", userId: "a", trips: 2 }] },
    tripCharge: { findMany: async () => [{ passId: "p1" }] },
  };
  const [a, b] = await loadUsersTable(db, NOW);
  assert.deepEqual([a.passTrips, b.passTrips], [3, 0]);
  assert.equal(recentFrom, "2026-02-14T00:00:00.000Z");
  assert.equal(a.generations30d, 2);
  assert.equal(a.savedTrips, 1);
  assert.deepEqual(a.lastActivity, ago(5));
  assert.deepEqual([b.generations30d, b.savedTrips, b.lastActivity], [0, 0, null]);
});

test("loadRevenue: net of refunds, other currencies never added to USD, no margin without revenue", async () => {
  const db = (paid, cost, passes = []) => ({
    invoice: { groupBy: async () => paid, findMany: async () => [] },
    tripPass: { groupBy: async () => passes },
    costLog: { aggregate: async () => ({ _sum: { totalCost: cost } }) },
  });
  const row = (currency, amountPaid, amountRefunded) => ({ currency, _count: { _all: 1 }, _sum: { amountPaid, amountRefunded } });

  const r = await loadRevenue(db([row("usd", 1099, 99), row("eur", 500, 0)], "2.500000"), null);
  assert.equal(r.netUsd, 10);
  assert.equal(r.grossProfit, 7.5);
  assert.equal(r.margin, 75);
  assert.equal(r.paidCount, 2);

  // Trip Passes add to the same totals, net of their refunds.
  const wheres = [];
  const withPasses = db([row("usd", 699, 0)], "0", [row("usd", 998, 499)]);
  withPasses.tripPass.groupBy = async ({ where }) => { wheres.push(where); return [row("usd", 998, 499)]; };
  const p = await loadRevenue(withPasses, ago(24));
  assert.equal(p.netUsd, 11.98);
  assert.deepEqual([p.paidCount, p.passCount, p.byCurrency.length], [1, 1, 1]);
  assert.deepEqual(wheres, [{ purchasedAt: { gte: ago(24) } }], "passes are dated by purchase");

  const empty = await loadRevenue(db([], null), null);
  assert.deepEqual([empty.netUsd, empty.grossProfit, empty.margin], [0, 0, null]);
});

test("loadTripStats: passes sold, usable and revoked, and the trips taken from paid plans", async () => {
  const db = {
    tripPass: { count: async (args) => (!args ? 5 : args.where.expiresAt ? 3 : 1) },
    tripCharge: { count: async ({ where }) => (where.source === "pass" ? 4 : 7) },
  };
  assert.deepEqual(await loadTripStats(db, NOW), { sold: 5, active: 3, revoked: 1, passTrips: 4, subscriptionTrips: 7 });
});

test("loadFunnel: all time starts at the epoch and the date parameter is normalised to UTC", async () => {
  let seen;
  const row = { signedUp: 3, generated: 2, saved: 1, savedOnly: 0 };
  const db = { $queryRaw: async (strings, ...values) => { seen = { strings, values }; return [row]; } };
  assert.deepEqual(await loadFunnel(db, null), row);
  assert.equal(seen.values[0].getTime(), 0);
  assert.match(seen.strings[1], /^::timestamptz AT TIME ZONE 'UTC'/);
});

// ─── Money and text ───────────────────────────────────────────────────────────

test("money formatting", () => {
  assert.equal(formatUsd(0), "$0.00");
  assert.equal(formatUsd(1234.5), "$1,234.50");
  assert.equal(formatUsd(0.12345, 4), "$0.1235");
  assert.equal(formatUsd(-3.2), "-$3.20");
  assert.equal(formatUsd(-0.0001), "$0.00", "no negative zero");
  assert.equal(formatUsd(null), "—");
  assert.equal(formatMinor(1099, "usd"), "$10.99");
  assert.equal(formatMinor(500, "eur"), "€5.00");
  assert.equal(formatMinor(500, "jpy"), "¥500", "zero-decimal currency");
});

test("excerpt flattens whitespace and truncates to the limit", () => {
  assert.equal(excerpt("  a\n\n b  ", 10), "a b");
  assert.equal(excerpt("abcdefghij", 5), "abcd…");
});

test("summariseFeeds: grouped by source, failing feeds listed, newest times kept", () => {
  const feed = (name, lastStatus, hours) => ({ feed: name, lastStatus, lastRunAt: ago(hours), lastSuccessAt: lastStatus === "error" ? null : ago(hours), lastError: null });
  const { sources, failing } = summariseFeeds([feed("fcdo:japan", "ok", 5), feed("fcdo:italy", "error", 1), feed("state", "not_modified", 2)]);
  assert.deepEqual(sources.map((s) => [s.source, s.feeds, s.failing]), [["fcdo", 2, 1], ["state", 1, 0]]);
  assert.deepEqual(sources[0].lastRunAt, ago(1));
  assert.deepEqual(sources[0].lastSuccessAt, ago(5));
  assert.deepEqual(failing.map((f) => f.feed), ["fcdo:italy"]);
});

// ─── Section isolation ────────────────────────────────────────────────────────

test("section runner: a failure is contained and reported, and at most `max` sections run at once", async () => {
  const reported = [];
  const section = createSectionRunner(2, (name) => reported.push(name));
  let running = 0;
  let peak = 0;
  const load = (value) => async () => {
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    if (value === "boom") throw new Error("database down");
    return value;
  };
  const results = await Promise.all([1, "boom", 3, 4, 5, 6].map((v) => section(`s${v}`, load(v))));
  assert.deepEqual(results[0], { ok: true, data: 1 });
  assert.deepEqual(results[1], { ok: false });
  assert.deepEqual(results.slice(2).map((r) => r.data), [3, 4, 5, 6]);
  assert.deepEqual(reported, ["sboom"]);
  assert.equal(peak, 2);
  assert.deepEqual(await section("later", load(7)), { ok: true, data: 7 }, "slots are released");
});

// ─── Route guards ─────────────────────────────────────────────────────────────

const adminFiles = readdirSync(new URL("../src/app/admin", import.meta.url), { recursive: true })
  .map((f) => `src/app/admin/${f.replaceAll("\\", "/")}`)
  .filter((f) => /\.(ts|tsx)$/.test(f));

test("every file under src/app/admin gates with isAdmin and notFound before any data access", () => {
  assert.ok(adminFiles.length >= 5, "admin pages found");
  for (const file of adminFiles) {
    const body = read(file).replace(/^import[\s\S]*?from\s+["'][^"']+["'];?$/gm, "");
    const gate = body.match(/const \{ userId \} = await auth\(\{ checkRevoked: true \}\);\s*if \(!isAdmin\(userId\)\) notFound\(\);/);
    assert.ok(gate, `${file}: missing the admin gate`);
    const access = body.search(/\bprisma\b|\bsection\(|\bload[A-Z]\w*\(|\badminSections\(|\bfetch\(/);
    assert.ok(access === -1 || access > gate.index, `${file}: data access before the gate`);
    assert.doesNotMatch(body, /generateMetadata|generateStaticParams|["']use (client|server)["']/, `${file}: runs outside the gate`);
    assert.match(body, /export const dynamic = "force-dynamic"/, file);
    assert.match(body, /robots:\s*\{\s*index:\s*false/, `${file}: noindex`);
  }
});

test("/admin is not advertised in robots.txt and stays out of the service worker's caches", () => {
  // The pages answer 404 to non-admins and are noindex; listing the path publicly would reveal that it exists.
  assert.ok(![].concat(robots().rules.disallow).some((p) => p.startsWith("/admin")));
  assert.match(read("src/app/sw.ts"), /url\.pathname\.startsWith\("\/admin"\),\s*handler: new NetworkOnly\(\)/);
});
