// The guest's one trip per 30 days (src/lib/ratelimit.ts). Redis is faked: no network.
// Run: node --test scripts/test-guest-trip.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.EMAIL_HASH_PEPPER = "test-pepper";
process.env.NODE_ENV = "test";
const rl = await import("../src/lib/ratelimit.ts");

const store = new Map(); // key -> ttl seconds
const calls = [];
const redis = {
  set: async (key, value, { nx, ex }) => {
    calls.push(["set", key, ex, nx]);
    if (nx && store.has(key)) return null;
    store.set(key, ex);
    return "OK";
  },
  expire: async (key, ex) => { calls.push(["expire", key, ex]); if (store.has(key)) store.set(key, ex); return 1; },
  del: async (key) => { calls.push(["del", key]); return store.delete(key) ? 1 : 0; },
};
const claimGuestTrip = (ip) => rl.claimGuestTrip(ip, redis);
const confirmGuestTrip = (ip) => rl.confirmGuestTrip(ip, redis);
const releaseGuestTrip = (ip) => rl.releaseGuestTrip(ip, redis);

const IP = "203.0.113.9";
const reset = () => { store.clear(); calls.length = 0; };

test("a claim holds for 15 minutes, only once, under a key that does not contain the IP", async () => {
  reset();
  assert.equal(await claimGuestTrip(IP), true);
  assert.equal(await claimGuestTrip(IP), false);
  const [key, ttl] = [...store][0];
  assert.match(key, /^travalbee:guest-trip:test:tomb:[0-9a-f]{64}$/);
  assert.ok(!key.includes(IP));
  assert.equal(ttl, 15 * 60);
  assert.equal(calls[0][3], true, "set with nx");
  assert.equal(await claimGuestTrip("198.51.100.1"), true, "each address has its own");
});

test("success keeps it for 30 days; failure deletes it", async () => {
  reset();
  await claimGuestTrip(IP);
  await confirmGuestTrip(IP);
  assert.deepEqual([...store.values()], [30 * 24 * 60 * 60]);
  assert.equal(await claimGuestTrip(IP), false);
  await releaseGuestTrip(IP);
  assert.equal(store.size, 0);
  assert.equal(await claimGuestTrip(IP), true);
});

test("confirm is retried once", async () => {
  reset();
  await claimGuestTrip(IP);
  const real = redis.expire;
  let failures = 1;
  redis.expire = async (...args) => { if (failures-- > 0) throw new Error("blip"); return real(...args); };
  try {
    await confirmGuestTrip(IP);
    assert.deepEqual([...store.values()], [30 * 24 * 60 * 60]);
  } finally { redis.expire = real; }
});

test("a Redis error or a missing pepper throws, so the route can fail closed", async () => {
  reset();
  const real = redis.set;
  redis.set = async () => { throw new Error("redis down"); };
  try {
    await assert.rejects(claimGuestTrip(IP), /redis down/);
  } finally { redis.set = real; }
  delete process.env.EMAIL_HASH_PEPPER;
  try {
    await assert.rejects(claimGuestTrip(IP), /EMAIL_HASH_PEPPER/);
    assert.equal(store.size, 0);
  } finally { process.env.EMAIL_HASH_PEPPER = "test-pepper"; }
});

test("isGenerationRunning reads the generation lock, and answers false when Redis fails", async () => {
  const asked = [];
  const exists = (answer) => ({ exists: async (key) => { asked.push(key); return answer; } });
  assert.equal(await rl.isGenerationRunning("ip:203.0.113.9", exists(1)), true);
  assert.equal(await rl.isGenerationRunning("u1", exists(0)), false);
  assert.deepEqual(asked, ["travalbee:generation-lock:ip:203.0.113.9", "travalbee:generation-lock:u1"]);
  assert.equal(await rl.isGenerationRunning("u1", { exists: async () => { throw new Error("redis down"); } }), false);
});
