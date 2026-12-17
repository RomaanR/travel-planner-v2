// /admin/traffic: the range and previous-period maths, the formatting helpers, and the loaders driven with a
// stand-in Prisma client (no database), plus the wiring. Run: node --test scripts/test-admin-traffic.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_RANGE, NO_COMPARISON_NOTE, RANGES, changePercent, countryName, flagEmoji, formatChange, parseRange, rangeWindow, sharePercent, viewsPerVisitor,
} from "../src/lib/admin/trafficModel.ts";
import {
  LIVE_WINDOW_MS, MIN_CHART_DAYS, TOP_ROWS, loadBreakdowns, loadConversions, loadDailyTraffic, loadSources, loadTrafficTotals,
} from "../src/lib/admin/trafficQueries.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const NOW = new Date("2026-12-17T10:30:00.000Z");

// ─── Range ────────────────────────────────────────────────────────────────────

test("parseRange: the four values, 7 days for anything else", () => {
  assert.deepEqual(RANGES.map((r) => r.value), ["today", "7d", "30d", "90d"]);
  assert.equal(DEFAULT_RANGE, "7d");
  for (const ok of ["today", "7d", "30d", "90d"]) assert.equal(parseRange(ok), ok);
  for (const bad of [undefined, "", "all", "1d", "7D", "7d;drop", ["30d", "90d"], "__proto__"]) assert.equal(parseRange(bad), "7d", String(bad));
});

test("rangeWindow: whole UTC days ending today, previous period of equal length right before it", () => {
  assert.deepEqual(rangeWindow("today", NOW), {
    range: "today", days: 1, start: "2026-12-17", end: "2026-12-18", prevStart: "2026-12-16", prevEnd: "2026-12-17", previousLabel: "yesterday", comparable: true,
  });
  assert.deepEqual(rangeWindow("7d", NOW), {
    range: "7d", days: 7, start: "2026-12-11", end: "2026-12-18", prevStart: "2026-12-04", prevEnd: "2026-12-11", previousLabel: "the previous 7 days", comparable: true,
  });
  const w30 = rangeWindow("30d", NOW);
  assert.deepEqual([w30.start, w30.prevStart, w30.prevEnd], ["2026-11-18", "2026-10-19", "2026-11-18"]);
  const w90 = rangeWindow("90d", NOW);
  assert.deepEqual([w90.start, w90.end, w90.prevStart, w90.prevEnd], ["2026-09-19", "2026-12-18", "2026-06-21", "2026-09-19"]);
});

test("rangeWindow: the previous period is only offered while its page views are still kept (90 days)", () => {
  assert.deepEqual(RANGES.map((r) => [r.value, rangeWindow(r.value, NOW).comparable]), [["today", true], ["7d", true], ["30d", true], ["90d", false]]);
  assert.equal(NO_COMPARISON_NOTE, "n/a: retention is 90 days");
});

test("rangeWindow: equal lengths and no gap or overlap for every range, across month and year ends and a leap day", () => {
  const day = (s) => Date.parse(s);
  for (const now of ["2026-12-17T10:30:00Z", "2027-01-02T00:00:00Z", "2028-03-01T23:59:59Z", "2026-03-01T00:00:00Z"]) {
    for (const { value, days } of RANGES) {
      const w = rangeWindow(value, new Date(now));
      assert.equal((day(w.end) - day(w.start)) / 86_400_000, days, `${now} ${value} length`);
      assert.equal((day(w.prevEnd) - day(w.prevStart)) / 86_400_000, days, `${now} ${value} previous length`);
      assert.equal(w.prevEnd, w.start, `${now} ${value} contiguous`);
    }
  }
  assert.equal(rangeWindow("7d", new Date("2028-03-01T12:00:00Z")).start, "2028-02-24", "leap day counted");
});

test("rangeWindow: the day changes at midnight UTC, not local time", () => {
  assert.equal(rangeWindow("today", new Date("2026-12-17T23:59:59.999Z")).start, "2026-12-17");
  assert.equal(rangeWindow("today", new Date("2026-12-18T00:00:00.000Z")).start, "2026-12-18");
  assert.equal(rangeWindow("today", new Date("2026-12-18T01:00:00+05:00")).start, "2026-12-17");
});

// ─── Numbers ──────────────────────────────────────────────────────────────────

test("changePercent and formatChange: change against the previous period, a dash when there is none", () => {
  assert.equal(changePercent(150, 100), 50);
  assert.equal(changePercent(50, 100), -50);
  assert.equal(changePercent(100, 100), 0);
  assert.equal(changePercent(5, 0), null, "no previous period");
  assert.equal(changePercent(0, 0), null);
  assert.equal(formatChange(50), "+50.0%");
  assert.equal(formatChange(-4), "-4.0%");
  assert.equal(formatChange(0), "0.0%");
  assert.equal(formatChange(0.04), "0.0%", "a rounded-away change carries no sign");
  assert.equal(formatChange(-0.04), "0.0%");
  assert.equal(formatChange(null), "—");
  assert.equal(formatChange(1234.56), "+1234.6%");
});

test("sharePercent and viewsPerVisitor", () => {
  assert.equal(sharePercent(25, 100), 25);
  assert.equal(sharePercent(5, 0), 0);
  assert.equal(sharePercent(150, 100), 100, "never past the bar");
  assert.equal(viewsPerVisitor(30, 10), 3);
  assert.equal(viewsPerVisitor(0, 0), null);
  assert.equal(viewsPerVisitor(5, 0), null);
});

test("countryName and flagEmoji: names from the code, Unknown for XX or anything else", () => {
  assert.equal(countryName("US"), "United States");
  assert.equal(countryName("LK"), "Sri Lanka");
  assert.equal(countryName("GB"), "United Kingdom");
  assert.equal(countryName("XX"), "Unknown");
  for (const bad of ["", "x", "usa", "U1", "us"]) assert.equal(countryName(bad), "Unknown", bad);
  for (const unknown of ["ZZ", "T1", "A1", "A2", "O1"]) {
    assert.equal(countryName(unknown), "Unknown", unknown);
    assert.equal(flagEmoji(unknown), "", unknown);
  }
  assert.equal(flagEmoji("US"), "\u{1F1FA}\u{1F1F8}");
  assert.equal(flagEmoji("LK"), "\u{1F1F1}\u{1F1F0}");
  for (const bad of ["XX", "ZZ", "", "us", "USA", "1A"]) assert.equal(flagEmoji(bad), "", bad);
});

// ─── Loaders with a stand-in client ───────────────────────────────────────────

/** Records the SQL text and bound values of each $queryRaw call; answers from `answers` in order. */
function fakeDb(answers) {
  const calls = [];
  const queue = [...answers];
  return {
    calls,
    $queryRaw: async (strings, ...values) => { calls.push({ sql: strings.join("?"), values }); return queue.shift() ?? []; },
    accountProfile: { count: async ({ where }) => { calls.push({ model: "accountProfile", where }); return 3; } },
    trip: { count: async ({ where }) => { calls.push({ model: "trip", where }); return 2; } },
  };
}

test("loadTrafficTotals: one query for this and the previous period, one for the last five minutes, all values bound", async () => {
  const win = rangeWindow("7d", NOW);
  const db = fakeDb([[{ views: 70, visitors: 20, prevViews: 35, prevVisitors: 10 }], [{ live: 4 }]]);
  const totals = await loadTrafficTotals(db, win, NOW);
  assert.deepEqual(totals, { current: { views: 70, visitors: 20 }, previous: { views: 35, visitors: 10 }, live: 4 });
  const [main, live] = db.calls;
  assert.deepEqual(main.values, ["2026-12-11", "2026-12-11", "2026-12-11", "2026-12-11", "2026-12-04", "2026-12-18"]);
  assert.match(main.sql, /COUNT\(DISTINCT "visitorHash"\)/);
  assert.doesNotMatch(main.sql, /2026/, "no value is written into the SQL text");
  assert.equal(live.values[0].getTime(), NOW.getTime() - LIVE_WINDOW_MS);
  assert.equal(LIVE_WINDOW_MS, 5 * 60 * 1000);
  assert.match(live.sql, /AT TIME ZONE 'UTC'/);
});

test("loadConversions: sign-ups and saved trips for the range and the one before, as UTC day bounds", async () => {
  const win = rangeWindow("7d", NOW);
  const db = fakeDb([]);
  assert.deepEqual(await loadConversions(db, win), { signups: 3, prevSignups: 3, trips: 2, prevTrips: 2 });
  const iso = (d) => d.toISOString();
  const [s, ps, t, pt] = db.calls;
  assert.equal(s.model, "accountProfile");
  assert.deepEqual([iso(s.where.createdAt.gte), iso(s.where.createdAt.lt)], ["2026-12-11T00:00:00.000Z", "2026-12-18T00:00:00.000Z"]);
  assert.deepEqual([iso(ps.where.createdAt.gte), iso(ps.where.createdAt.lt)], ["2026-12-04T00:00:00.000Z", "2026-12-11T00:00:00.000Z"]);
  assert.equal(t.model, "trip");
  assert.equal(pt.model, "trip");
  assert.deepEqual([iso(pt.where.createdAt.gte), iso(pt.where.createdAt.lt)], ["2026-12-04T00:00:00.000Z", "2026-12-11T00:00:00.000Z"]);
});

test("loadDailyTraffic: every day filled with zeros, oldest first, at least a week even for Today", async () => {
  const db = fakeDb([[{ day: "2026-12-17", views: 9, visitors: 4 }, { day: "2026-12-15", views: 2, visitors: 1 }]]);
  const days = await loadDailyTraffic(db, rangeWindow("today", NOW), NOW);
  assert.equal(MIN_CHART_DAYS, 7);
  assert.equal(days.length, 7);
  assert.equal(days[0].day, "2026-12-11");
  assert.deepEqual(days.at(-1), { day: "2026-12-17", views: 9, visitors: 4 });
  assert.deepEqual(days[4], { day: "2026-12-15", views: 2, visitors: 1 });
  assert.deepEqual(days[1], { day: "2026-12-12", views: 0, visitors: 0 });
  assert.deepEqual(db.calls[0].values, ["2026-12-11", "2026-12-18"]);

  const long = await loadDailyTraffic(fakeDb([[]]), rangeWindow("90d", NOW), NOW);
  assert.equal(long.length, 90);
  assert.equal(long[0].day, "2026-09-19");
  assert.ok(long.every((d) => d.views === 0 && d.visitors === 0));
});

test("loadBreakdowns: one query, rows split by dimension, extra fields dropped, limit bound", async () => {
  const rows = [
    { dim: "country", label: "US", views: 10, visitors: 4 }, { dim: "country", label: "XX", views: 1, visitors: 1 },
    { dim: "page", label: "/", views: 8, visitors: 5 },
    { dim: "device", label: "mobile", views: 6, visitors: 3 },
    { dim: "browser", label: "Safari", views: 6, visitors: 3 },
    { dim: "os", label: "iOS", views: 6, visitors: 3 },
  ];
  const db = fakeDb([rows]);
  const b = await loadBreakdowns(db, rangeWindow("30d", NOW));
  assert.equal(db.calls.length, 1);
  assert.deepEqual(b.countries, [{ label: "US", views: 10, visitors: 4 }, { label: "XX", views: 1, visitors: 1 }]);
  assert.deepEqual(b.pages, [{ label: "/", views: 8, visitors: 5 }]);
  assert.deepEqual([b.devices.length, b.browsers.length, b.systems.length], [1, 1, 1]);
  assert.equal(db.calls[0].values.filter((v) => v === TOP_ROWS).length, 5);
  assert.equal(db.calls[0].values.filter((v) => v === "2026-11-18").length, 5);
  assert.equal((await loadBreakdowns(fakeDb([[]]), rangeWindow("7d", NOW))).countries.length, 0);
});

test("loadSources: first view of each visitor's day decides the source; campaigns only from tagged views", async () => {
  const db = fakeDb([[{ label: "Direct", visitors: 5 }, { label: "google.com", visitors: 3 }], [{ label: "news / email / spring", visitors: 2 }]]);
  const { sources, campaigns } = await loadSources(db, rangeWindow("7d", NOW));
  assert.equal(sources[0].label, "Direct");
  assert.equal(campaigns[0].label, "news / email / spring");
  assert.match(db.calls[0].sql, /DISTINCT ON \("visitorHash"\)[\s\S]*COALESCE\("utmSource", "referrerHost", 'Direct'\)[\s\S]*ORDER BY "visitorHash", "createdAt"/);
  assert.match(db.calls[1].sql, /"utmSource" IS NOT NULL OR "utmMedium" IS NOT NULL OR "utmCampaign" IS NOT NULL/);
});

test("the queries use bound parameters only: no raw or unsafe SQL anywhere", () => {
  const src = read("src/lib/admin/trafficQueries.ts");
  assert.doesNotMatch(src, /queryRawUnsafe|executeRawUnsafe|Prisma\.raw/);
  // Every ${...} is a bound value (the one `day` is the date string inside startOf): none is a column or table name.
  for (const m of src.matchAll(/\$\{([^}]+)\}/g)) {
    assert.match(m[1], /^(day|win\.\w+|utcDayKey\(.+\)|new Date\(.+\)|TOP_ROWS)$/, m[1]);
  }
});

// ─── Wiring ───────────────────────────────────────────────────────────────────

test("Traffic is in the admin tab bar and keeps its own range out of the other tabs' links", () => {
  const ui = read("src/components/admin/ui.tsx");
  assert.match(ui, /key: "traffic",\s+label: "Traffic",\s+href: "\/admin\/traffic"/);
  assert.match(ui, /period && param === "period"/);
  assert.match(read("src/components/admin/TrafficView.tsx"), /periods=\{RANGES\} param="range"/);
});

test("the 90-day view shows the retention note instead of a comparison for page-view figures, and still compares sign-ups and trips", () => {
  const view = read("src/components/admin/TrafficView.tsx").replace(/\s+/g, " ");
  assert.match(view, /NO_COMPARISON_NOTE/);
  assert.equal([...view.matchAll(/versus\([^)]*win\.comparable\)/g)].length, 2, "visitors and page views");
  assert.match(view, /!win\.comparable \? NO_COMPARISON_NOTE/, "views per visitor");
  assert.match(view, /hint=\{versus\(t\.signups, t\.prevSignups\)\}/);
  assert.match(view, /hint=\{versus\(t\.trips, t\.prevTrips\)\}/);
  assert.match(view, /Page views are kept 90 days, so there is no period to compare with/);
});

test("AdminShell keeps its types: other tabs take a Period, a custom choice needs options and a parameter (checked by tsc)", () => {
  const check = read("src/components/admin/ui.typecheck.tsx");
  assert.equal([...check.matchAll(/@ts-expect-error/g)].length, 2);
  assert.match(read("src/components/admin/ui.tsx"), /\| \{ period\?: Period; periods\?: undefined; param\?: undefined \}/);
});

test("the page reads ?range, and each section loads on its own so one failing query leaves the rest", () => {
  const page = read("src/app/admin/traffic/page.tsx");
  assert.match(page, /parseRange\(searchParams\.range\)/);
  for (const name of ["traffic_totals", "traffic_daily", "traffic_breakdowns", "traffic_sources"]) assert.match(page, new RegExp(`section\\("${name}"`));
});

test("the dashboard says what the numbers are: unique visitors per day, summed", () => {
  const view = read("src/components/admin/TrafficView.tsx").replace(/\s+/g, " ");
  assert.match(view, /Unique visitors are counted per day, so a range adds up each day's visitors/);
  assert.match(view, /No visits recorded yet/);
  assert.match(view, /Live now/);
  assert.match(view, /Visitors in the last 5 minutes/);
});
