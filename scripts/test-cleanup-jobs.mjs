// The daily cleanup jobs (src/lib/cleanupJobs.ts): each one has its own try/catch and warning, so one failing
// job never stops the others, and the page-view retention runs first. Fake client only.
// Run: node --test scripts/test-cleanup-jobs.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PAGE_VIEW_RETENTION_DAYS, runCleanupJobs } from "../src/lib/cleanupJobs.ts";

const NOW = Date.parse("2026-12-17T00:00:00Z");
const DAY = 86_400_000;

function fakeDb(failing = {}) {
  const calls = [];
  const op = (model, method, count) => async (args) => {
    calls.push({ model, method, args });
    if (failing[model]) throw Object.assign(new Error(`secret row value ${model}`), { name: "PrismaClientKnownRequestError", code: "P2021" });
    return { count };
  };
  return {
    calls,
    pageView: { deleteMany: op("pageView", "deleteMany", 11) },
    placeCache: { deleteMany: op("placeCache", "deleteMany", 22) },
    stripeEvent: { deleteMany: op("stripeEvent", "deleteMany", 33) },
    costLog: { updateMany: op("costLog", "updateMany", 44) },
  };
}

function logger() {
  const events = [];
  const log = (name, fields, level = "info") => events.push({ name, fields, level });
  log.events = events;
  return log;
}

test("all jobs run, page views first, each with its own cutoff", async () => {
  const db = fakeDb();
  const counts = await runCleanupJobs(db, NOW, logger());
  assert.deepEqual(counts, { pageViewsDeleted: 11, placeCacheDeleted: 22, stripeEventsPruned: 33, tombstonesCleared: 44 });
  assert.deepEqual(db.calls.map((c) => c.model), ["pageView", "placeCache", "stripeEvent", "costLog"]);
  const [pv, pc, se, cl] = db.calls.map((c) => c.args);
  assert.equal(PAGE_VIEW_RETENTION_DAYS, 90);
  assert.equal(pv.where.createdAt.lt.getTime(), NOW - 90 * DAY);
  assert.equal(pc.where.updatedAt.lt.getTime(), NOW - 90 * DAY);
  assert.equal(se.where.processedAt.lt.getTime(), NOW - 30 * DAY);
  assert.deepEqual(cl.where.userId, { startsWith: "tomb:" });
  assert.equal(cl.where.createdAt.lt.getTime(), NOW - 31 * DAY);
  assert.deepEqual(cl.data, { userId: null });
});

test("one failing job never stops the others, whichever it is, and it gets its own warning", async () => {
  const warningFor = { pageView: "cron_cleanup_pageviews_failed", placeCache: "cron_cleanup_placecache_failed", stripeEvent: "cron_cleanup_stripe_events_failed", costLog: "cron_cleanup_tombstones_failed" };
  const key = { pageView: "pageViewsDeleted", placeCache: "placeCacheDeleted", stripeEvent: "stripeEventsPruned", costLog: "tombstonesCleared" };
  for (const failing of Object.keys(warningFor)) {
    const db = fakeDb({ [failing]: true });
    const log = logger();
    const counts = await runCleanupJobs(db, NOW, log);
    assert.equal(db.calls.length, 4, `${failing}: every job was attempted`);
    for (const [model, name] of Object.entries(key)) assert.equal(counts[name], model === failing ? null : { pageView: 11, placeCache: 22, stripeEvent: 33, costLog: 44 }[model], `${failing} ${name}`);
    assert.deepEqual(log.events, [{ name: warningFor[failing], fields: { errorName: "PrismaClientKnownRequestError", code: "P2021" }, level: "warn" }]);
  }
});

test("every job failing still completes, with a warning each and no row data in them", async () => {
  const db = fakeDb({ pageView: true, placeCache: true, stripeEvent: true, costLog: true });
  const log = logger();
  const counts = await runCleanupJobs(db, NOW, log);
  assert.deepEqual(counts, { pageViewsDeleted: null, placeCacheDeleted: null, stripeEventsPruned: null, tombstonesCleared: null });
  assert.equal(log.events.length, 4);
  assert.ok(log.events.every((e) => e.level === "warn"));
  assert.ok(!JSON.stringify(log.events).includes("secret row value"), "database error messages can quote rows");
});

test("a table that is missing (analytics SQL not applied yet) does not stop the other jobs from running", async () => {
  const db = fakeDb({ pageView: true });
  const counts = await runCleanupJobs(db, NOW, logger());
  assert.equal(counts.placeCacheDeleted, 22);
  assert.equal(counts.stripeEventsPruned, 33);
  assert.equal(counts.tombstonesCleared, 44);
});

test("the route runs the jobs and keeps its completion event and 202 answers", () => {
  const src = readFileSync(new URL("../src/app/api/cron/cleanup/route.ts", import.meta.url), "utf8");
  assert.match(src, /runCleanupJobs\(prisma, Date\.now\(\), logEvent\)/);
  for (const field of ["placeCacheDeleted", "stripeEventsPruned", "tombstonesCleared", "pageViewsDeleted"]) assert.match(src, new RegExp(`${field}:`));
  assert.match(src, /logEvent\("cron_cleanup_complete"/);
  assert.match(src, /status: "started" \}, \{ status: 202 \}/);
  assert.match(src, /already_running/);
  assert.match(src, /finally \{\s*running = false;/);
});
