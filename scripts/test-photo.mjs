// /api/photo reports upstream failures: node --test scripts/test-photo.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

const KEY = "KEY-that-must-never-be-logged";
process.env.MAPS_SERVER_KEY = KEY;
const calls = { counted: 0 };
globalThis.__qa = {
  mods: {
    "@/lib/ratelimit": {
      DAILY_CAPS: { photos: 1 }, getClientIp: () => "203.0.113.1", limitFailOpen: async () => true, photoRatelimit: {},
      redis: { incr: async () => { calls.counted++; }, expire: async () => {} }, withinDailyBudget: async () => true, withTimeout: (p) => p,
    },
    "@/lib/places": { PHOTO_NAME_PATTERN: /^places\/[^/]+\/photos\/[^/]+$/, photoMediaUrl: (ref) => `https://places.googleapis.com/v1/${ref}/media?key=${KEY}` },
  },
};
globalThis.__qaStubs = Object.fromEntries(Object.entries(globalThis.__qa.mods).map(([k, v]) => [k, Object.keys(v)]));
await import("./qa-register.mjs");
const { GET } = await import("../src/app/api/photo/route.ts");

const get = () => GET(new Request("http://x.test/api/photo?ref=" + encodeURIComponent("places/abc/photos/def")));

test("an upstream failure is logged once a minute with its status or error name, never the key, and still answers 502", async () => {
  const lines = [];
  const origLog = console.log, origFetch = globalThis.fetch, origNow = Date.now;
  console.log = (l) => lines.push(JSON.parse(l));
  let now = origNow() + 10 * 60_000;
  Date.now = () => now;
  try {
    globalThis.fetch = async () => new Response("denied", { status: 403 });
    assert.equal((await get()).status, 502);
    assert.equal((await get()).status, 502);
    assert.equal(lines.length, 1, "throttled to one warning a minute");
    assert.deepEqual([lines[0].name, lines[0].level, lines[0].status], ["photo_upstream_failed", "warn", 403]);

    now += 61_000;
    globalThis.fetch = async () => { throw Object.assign(new Error(`timed out fetching key=${KEY}`), { name: "TimeoutError" }); };
    assert.equal((await get()).status, 502);
    assert.equal(lines.length, 2);
    assert.equal(lines[1].error, "TimeoutError");
    assert.ok(!JSON.stringify(lines).includes(KEY), "no key material in the log");

    now += 61_000;
    globalThis.fetch = async () => new Response("img", { status: 200, headers: { "content-type": "image/png" } });
    assert.equal((await get()).status, 200);
    assert.equal(lines.length, 2, "a good photo logs nothing");
  } finally { console.log = origLog; globalThis.fetch = origFetch; Date.now = origNow; }
});
