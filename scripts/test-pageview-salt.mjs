// The random daily salt of the visitor hash (src/lib/pageviewSalt.ts): created once per UTC day with SET NX,
// shared through Redis, never derived from a secret, and replaced by a per-process salt (with a warning) when
// Redis is down. Fakes only. Run: node --test scripts/test-pageview-salt.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { FALLBACK_RETRY_MS, SALT_TTL_SECONDS, createSaltProvider } from "../src/lib/pageviewSalt.ts";
import { visitorHash } from "../src/lib/pageview.ts";

/** A Redis stand-in with SET NX and GET; `down` makes every call throw, `slow` makes it never answer. */
function fakeRedis() {
  const data = new Map();
  const calls = [];
  const r = {
    data, calls, down: false, slow: false,
    async set(key, value, options) {
      calls.push(["set", key, options]);
      if (r.slow) return new Promise(() => {});
      if (r.down) throw new Error("ECONNREFUSED");
      if (options.nx && data.has(key)) return null;
      data.set(key, value);
      return "OK";
    },
    async get(key) {
      calls.push(["get", key]);
      if (r.down) throw new Error("ECONNREFUSED");
      return data.get(key) ?? null;
    },
  };
  return r;
}

const counter = () => { let n = 0; return () => `salt-r${++n}`; };

test("the first call of a day creates the salt with SET NX and a 48 hour expiry", async () => {
  const store = fakeRedis();
  const salt = await createSaltProvider({ store, random: counter() })("2026-12-17");
  assert.equal(salt, "salt-r1");
  assert.deepEqual(store.calls[0], ["set", "travalbee:pageview-salt:2026-12-17", { nx: true, ex: 48 * 60 * 60 }]);
  assert.equal(SALT_TTL_SECONDS, 172800);
  assert.equal(store.data.get("travalbee:pageview-salt:2026-12-17"), "salt-r1");
});

test("the salt is kept for the day in the process: Redis is asked once", async () => {
  const store = fakeRedis();
  const saltFor = createSaltProvider({ store, random: counter() });
  const first = await saltFor("2026-12-17");
  for (let i = 0; i < 5; i++) assert.equal(await saltFor("2026-12-17"), first);
  assert.equal(store.calls.length, 1);
});

test("a burst of first views at once makes one salt, not several", async () => {
  const store = fakeRedis();
  const saltFor = createSaltProvider({ store, random: counter() });
  const salts = await Promise.all(Array.from({ length: 20 }, () => saltFor("2026-12-17")));
  assert.equal(new Set(salts).size, 1);
  assert.equal(store.calls.filter((c) => c[0] === "set").length, 1);
});

test("two tasks share one salt through Redis: the loser of SET NX reads the winner's", async () => {
  const store = fakeRedis();
  const a = createSaltProvider({ store, random: counter() });
  const b = createSaltProvider({ store, random: () => "salt-other-task" });
  const fromA = await a("2026-12-17");
  const fromB = await b("2026-12-17");
  assert.equal(fromB, fromA);
  assert.notEqual(fromB, "salt-other-task");
});

test("every day gets its own random salt, and the next day's is not related to the last", async () => {
  const store = fakeRedis();
  const saltFor = createSaltProvider({ store, random: counter() });
  const monday = await saltFor("2026-12-14");
  const tuesday = await saltFor("2026-12-15");
  assert.notEqual(monday, tuesday);
  assert.equal(await saltFor("2026-12-15"), tuesday);
  // The same person on two days is two different visitors.
  assert.notEqual(visitorHash(monday, "203.0.113.7", "UA"), visitorHash(tuesday, "203.0.113.7", "UA"));
  // And the same visitor all day is one.
  assert.equal(visitorHash(tuesday, "203.0.113.7", "UA"), visitorHash(tuesday, "203.0.113.7", "UA"));
});

test("the default salts are random: two providers without Redis agreement differ, and nothing is derived from the environment", async () => {
  const saltsOf = async () => createSaltProvider({ store: fakeRedis() })("2026-12-17");
  const [a, b] = [await saltsOf(), await saltsOf()];
  assert.match(a, /^salt-[0-9a-f]{64}$/);
  assert.notEqual(a, b);
  const before = process.env.EMAIL_HASH_PEPPER;
  process.env.EMAIL_HASH_PEPPER = "same-pepper";
  try {
    const x = await createSaltProvider({ store: fakeRedis() })("2026-12-17");
    const y = await createSaltProvider({ store: fakeRedis() })("2026-12-17");
    assert.notEqual(x, y, "the same pepper and day give different salts");
  } finally {
    if (before === undefined) delete process.env.EMAIL_HASH_PEPPER; else process.env.EMAIL_HASH_PEPPER = before;
  }
});

test("Redis down: a per-process random salt, stable for the day, and never one derived from a secret", async () => {
  const store = fakeRedis();
  store.down = true;
  let t = 1_000_000;
  const saltFor = createSaltProvider({ store, random: counter(), now: () => t });
  const first = await saltFor("2026-12-17");
  assert.match(first, /^salt-r/);
  t += 10_000;
  assert.equal(await saltFor("2026-12-17"), first, "stable inside the retry window");
  assert.notEqual(await saltFor("2026-12-18"), first, "a new day gets a new one");
});

test("Redis answering slowly counts as down (the request is not held up)", async () => {
  const store = fakeRedis();
  store.slow = true;
  const t0 = performance.now();
  const salt = await createSaltProvider({ store, random: counter(), timeoutMs: 30 })("2026-12-17");
  assert.match(salt, /^salt-r/);
  assert.ok(performance.now() - t0 < 1000);
});

test("Redis answering neither SET nor GET (no salt at all) falls back too", async () => {
  const store = { calls: [], set: async () => null, get: async () => null };
  assert.match(await createSaltProvider({ store, random: counter() })("2026-12-17"), /^salt-r/);
});

test("when Redis comes back the task moves to the shared salt after the retry delay", async () => {
  const store = fakeRedis();
  store.down = true;
  let t = 0;
  const saltFor = createSaltProvider({ store, random: counter(), now: () => t });
  const own = await saltFor("2026-12-17");
  store.down = false;
  store.data.set("travalbee:pageview-salt:2026-12-17", "salt-shared");
  assert.equal(await saltFor("2026-12-17"), own, "not asked again yet");
  t += FALLBACK_RETRY_MS;
  assert.equal(await saltFor("2026-12-17"), "salt-shared");
  assert.equal(await saltFor("2026-12-17"), "salt-shared");
});

test("the fallback is announced in production, at most once a minute, with the reason and no more", async () => {
  const store = fakeRedis();
  store.down = true;
  let t = 5_000_000;
  const warnings = [];
  const saltFor = createSaltProvider({ store, now: () => t, warnOnFallback: true, warn: (reason) => warnings.push(reason) });
  await saltFor("2026-12-17");
  t += 1000; await saltFor("2026-12-17");
  assert.deepEqual(warnings, ["ECONNREFUSED"]);
  t += FALLBACK_RETRY_MS; await saltFor("2026-12-17"); // retried after a minute, still down: warned again
  assert.equal(warnings.length, 2);
  t += 5_000; await saltFor("2026-12-18"); // a new day, still inside the minute
  assert.equal(warnings.length, 2);
});

test("outside production the fallback is silent", async () => {
  const store = fakeRedis();
  store.down = true;
  const warnings = [];
  await createSaltProvider({ store, warnOnFallback: false, warn: (r) => warnings.push(r) })("2026-12-17");
  await createSaltProvider({ store, warn: (r) => warnings.push(r) })("2026-12-17");
  assert.deepEqual(warnings, []);
});
