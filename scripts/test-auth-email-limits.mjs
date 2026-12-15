// Email keys and the disposable-domain check (src/lib/auth/emailKey.ts) plus the auth limiters in
// src/lib/ratelimit.ts. Limiters are fakes: no Redis. Run: node --test scripts/test-auth-email-limits.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { normalizeEmail, tombstoneKey, tombstoneKeyFromEnv, isDisposableEmail, resetDisposableCache, PepperMissingError } from "../src/lib/auth/emailKey.ts";

process.env.UPSTASH_REDIS_REST_URL = "https://example.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "unused";
const rl = await import("../src/lib/ratelimit.ts");

test("normalizeEmail: case, whitespace, +tag, gmail dots, googlemail", () => {
  const cases = [
    ["  Ada.Lovelace@Gmail.com ", "adalovelace@gmail.com"],
    ["ada.lovelace+promo@gmail.com", "adalovelace@gmail.com"],
    ["a.d.a@googlemail.com", "ada@gmail.com"],
    ["ADA+x+y@GoogleMail.com", "ada@gmail.com"],
    ["ada.lovelace@example.com", "ada.lovelace@example.com"],
    ["ada.lovelace+news@example.com", "ada.lovelace@example.com"],
    ["ada@sub.gmail.com", "ada@sub.gmail.com"],
    ["+tag@gmail.com", "+tag@gmail.com"],
    ["not-an-email", "not-an-email"],
  ];
  for (const [input, expected] of cases) assert.equal(normalizeEmail(input), expected, input);
  assert.equal(normalizeEmail("a.b@gmail.com"), normalizeEmail("ab+z@googlemail.com"));
  assert.notEqual(normalizeEmail("a.b@example.com"), normalizeEmail("ab@example.com"), "dots matter outside gmail");
});

test("tombstoneKey: tomb: + HMAC-SHA256(pepper, normalized) hex, stable, pepper-dependent", async () => {
  const key = await tombstoneKey("Ada.Lovelace+x@Gmail.com", "pepper-one");
  const expected = "tomb:" + createHmac("sha256", "pepper-one").update("adalovelace@gmail.com").digest("hex");
  assert.equal(key, expected);
  assert.equal(await tombstoneKey("Ada.Lovelace+x@Gmail.com", "pepper-one"), key, "stable");
  assert.equal(await tombstoneKey("adalovelace@googlemail.com", "pepper-one"), key, "aliases collapse");
  assert.notEqual(await tombstoneKey("ada@example.com", "pepper-two"), await tombstoneKey("ada@example.com", "pepper-one"));
  assert.notEqual(await tombstoneKey("ada@example.com", "pepper-one"), await tombstoneKey("bob@example.com", "pepper-one"));
  assert.match(key, /^tomb:[0-9a-f]{64}$/);
  await assert.rejects(tombstoneKey("a@b.co", ""), /EMAIL_HASH_PEPPER/);
  assert.equal(await tombstoneKeyFromEnv("ada@example.com", { EMAIL_HASH_PEPPER: " pepper-one\n" }), await tombstoneKey("ada@example.com", "pepper-one"));
  await assert.rejects(tombstoneKeyFromEnv("ada@example.com", {}), /EMAIL_HASH_PEPPER/);
});

test("isDisposableEmail: known throwaway domains true, normal domains false, subdomains of listed domains true", async () => {
  resetDisposableCache();
  assert.equal(await isDisposableEmail("someone@mailinator.com"), true);
  assert.equal(await isDisposableEmail("someone@Mailinator.COM"), true);
  assert.equal(await isDisposableEmail("someone@x.mailinator.com"), true);
  assert.equal(await isDisposableEmail("someone@guerrillamail.com"), true);
  assert.equal(await isDisposableEmail("someone@gmail.com"), false);
  assert.equal(await isDisposableEmail("someone@example.com"), false);
  assert.equal(await isDisposableEmail("nodomain"), false);
});

test("isDisposableEmail: a list that cannot load means false (and is retried next time)", async () => {
  resetDisposableCache();
  assert.equal(await isDisposableEmail("someone@mailinator.com", async () => { throw new Error("missing"); }), false);
  assert.equal(await isDisposableEmail("someone@mailinator.com", async () => ["mailinator.com"]), true, "not cached after a failure");
  resetDisposableCache();
});

// ─── limiters ─────────────────────────────────────────────────────────────────
const fake = (result) => {
  const keys = [];
  return { keys, limit: async (key) => { keys.push(key); if (result instanceof Error) throw result; return result; } };
};
const ok = { success: true };
const blocked = { success: false };
const timedOut = { success: true, reason: "timeout" };

test("checkLimit: normal allow, a real limit hit is not an outage", async () => {
  assert.deepEqual(await rl.checkLimit(fake(ok), "k", "closed"), { allowed: true, unavailable: false });
  assert.deepEqual(await rl.checkLimit(fake(blocked), "k", "closed"), { allowed: false, unavailable: false });
  assert.deepEqual(await rl.checkLimit(fake(blocked), "k", "open"), { allowed: false, unavailable: false });
});

test("checkLimit: Redis error or Upstash timeout: open lets through, closed refuses, both say unavailable", async () => {
  for (const outage of [new Error("ECONNRESET"), timedOut]) {
    assert.deepEqual(await rl.checkLimit(fake(outage), "k", "open"), { allowed: true, unavailable: true });
    assert.deepEqual(await rl.checkLimit(fake(outage), "k", "closed"), { allowed: false, unavailable: true });
  }
});

test("fail modes per limiter: sign-up IP, email actions and code verify close; sign-in IP and sign-in email open", async () => {
  process.env.EMAIL_HASH_PEPPER = "test-pepper";
  const down = new Error("redis down");
  assert.equal((await rl.limitSignUpIp("203.0.113.9", fake(down))).allowed, false);
  assert.equal((await rl.limitEmailAction("a@b.co", fake(down))).allowed, false);
  assert.equal((await rl.limitCodeVerify("a@b.co", fake(down))).allowed, false);
  assert.equal((await rl.limitSignInIp("203.0.113.9", fake(down))).allowed, true);
  assert.equal((await rl.limitSignInEmail("a@b.co", fake(down))).allowed, true);
});

test("a missing EMAIL_HASH_PEPPER follows the same fail mode (closed for codes, open for sign-in), never a throw", async () => {
  const saved = process.env.EMAIL_HASH_PEPPER;
  delete process.env.EMAIL_HASH_PEPPER;
  const lines = [];
  const originalLog = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const f = fake(ok);
    assert.deepEqual(await rl.limitEmailAction("a@b.co", f), { allowed: false, unavailable: true });
    assert.deepEqual(await rl.limitSignInEmail("a@b.co", f), { allowed: true, unavailable: true });
    assert.equal(f.keys.length, 0, "limiter never called without a key");
  } finally { console.log = originalLog; process.env.EMAIL_HASH_PEPPER = saved; }
  // production (NODE_ENV unset here counts as strict): loud, error level, no email in it
  const event = lines.map((l) => { try { return JSON.parse(l); } catch { return null; } }).find((l) => l?.msg === "auth_pepper_missing");
  assert.ok(event, "auth_pepper_missing is logged at the first attempt");
  assert.equal(event.level, "error");
  assert.ok(!lines.join("\n").includes("a@b.co"));
});

test("a placeholder or blank pepper is no pepper", async () => {
  for (const raw of [undefined, "", "   ", "PLACEHOLDER-set-me", "placeholder-x"]) {
    await assert.rejects(tombstoneKeyFromEnv("a@b.co", { EMAIL_HASH_PEPPER: raw }), PepperMissingError, String(raw));
  }
  assert.match(await tombstoneKeyFromEnv("a@b.co", { EMAIL_HASH_PEPPER: "a-real-pepper" }), /^tomb:/);
});

test("resend limiters: their own objects and Redis prefixes, closed on an outage, IPv6 reduced to /64, email as hash", async () => {
  process.env.EMAIL_HASH_PEPPER = "test-pepper";
  assert.notEqual(rl.resendEmailRatelimit, rl.emailActionRatelimit);
  assert.notEqual(rl.resendIpRatelimit, rl.signUpIpRatelimit);
  assert.equal(typeof rl.resendEmailRatelimit.limit, "function");
  const down = new Error("redis down");
  assert.equal((await rl.limitResendEmail("a@b.co", fake(down))).allowed, false);
  assert.equal((await rl.limitResendIp("203.0.113.9", fake(down))).allowed, false);
  assert.deepEqual(await rl.limitResendEmail("a@b.co", fake(blocked)), { allowed: false, unavailable: false });
  const e = fake(ok), i = fake(ok);
  await rl.limitResendEmail("Ada.L+x@Gmail.com", e);
  await rl.limitResendIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd", i);
  assert.equal(e.keys[0], await tombstoneKey("adal@gmail.com", "test-pepper"));
  assert.equal(i.keys[0], "2001:0db8:0001:0002::/64");
  // the Redis prefixes (what actually separates the budgets) are distinct
  const prefixes = ["signUpIpRatelimit", "emailActionRatelimit", "resendEmailRatelimit", "resendIpRatelimit"].map((n) => rl[n].prefix);
  assert.equal(new Set(prefixes).size, 4);
});

test("limiter keys: IPv6 reduced to its /64 (and not reduced twice), emails only as the tombstone hash", async () => {
  process.env.EMAIL_HASH_PEPPER = "test-pepper";
  const a = fake(ok), b = fake(ok), c = fake(ok), d = fake(ok);
  await rl.limitSignUpIp("2001:db8:1:2:aaaa:bbbb:cccc:dddd", a);
  await rl.limitSignUpIp("2001:db8:1:2::9", b);
  await rl.limitSignUpIp("2001:0db8:0001:0002::/64", c);
  await rl.limitSignUpIp("203.0.113.9", d);
  assert.equal(a.keys[0], "2001:0db8:0001:0002::/64");
  assert.equal(a.keys[0], b.keys[0]);
  assert.equal(c.keys[0], "2001:0db8:0001:0002::/64");
  assert.equal(d.keys[0], "203.0.113.9");
  const e = fake(ok);
  await rl.limitEmailAction("Ada.L+x@Gmail.com", e);
  assert.equal(e.keys[0], await tombstoneKey("adal@gmail.com", "test-pepper"));
  assert.match(e.keys[0], /^tomb:[0-9a-f]{64}$/, "only the keyed hash, no raw email");
});

test("the five limiters exist and the existing ones are untouched", () => {
  for (const name of ["signUpIpRatelimit", "emailActionRatelimit", "signInIpRatelimit", "signInEmailRatelimit", "codeVerifyRatelimit",
    "ratelimit", "anonymousItineraryRatelimit", "tripsRatelimit", "checkoutRatelimit"]) {
    assert.equal(typeof rl[name]?.limit, "function", name);
  }
});
