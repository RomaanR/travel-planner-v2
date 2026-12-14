// QA: edge cases for getClientIp / normalizeIp (src/lib/ratelimit.ts). Run: node --test scripts/test-client-ip-edge.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.UPSTASH_REDIS_REST_URL = "https://example.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "unused";
const { getClientIp, normalizeIp } = await import("../src/lib/ratelimit.ts");

const prod = (headers) => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try { return getClientIp(new Headers(headers)); } finally { process.env.NODE_ENV = prev; }
};
const cf = (v, extra = {}) => prod({ "cloudfront-viewer-address": v, ...extra });

test("documented CloudFront formats", () => {
  assert.equal(cf("203.0.113.7:51234"), "203.0.113.7");
  assert.equal(cf("[2001:db8::1]:443"), "2001:0db8:0000:0000::/64");
  assert.equal(cf("  203.0.113.7:51234  "), "203.0.113.7", "surrounding whitespace is trimmed");
  assert.equal(cf("203.0.113.7"), "203.0.113.7", "no port still parses");
});

test("same /64 maps to one bucket, different /64 to different buckets", () => {
  assert.equal(cf("[2001:db8:1:2:aaaa:bbbb:cccc:dddd]:1"), cf("[2001:db8:1:2::9]:2"));
  assert.notEqual(cf("[2001:db8:1:2::1]:1"), cf("[2001:db8:1:3::1]:1"));
});

test("garbage, empty, whitespace, and hostile values yield null (never the forged XFF)", () => {
  const bad = ["garbage", "", "   ", ":", "[", "[]", "[]:80", "[::1", "999.999.999.999:1", "1.2.3:80", "1.2.3.4.5:80", "01.02.03.04:80",
    "<script>alert(1)</script>", "203.0.113.7;DROP TABLE", "-1", "0x7f.0.0.1:80",
    "\u0000", "203.0.113.7\u0000:80"];
  for (const v of bad) {
    let got;
    try { got = cf(v, { "x-forwarded-for": "6.6.6.6" }); } catch (e) { got = `THROW ${e.message}`; }
    // Header values with control chars are rejected by Headers itself (also fine: never reaches the limiter key).
    assert.ok(got === null || /THROW/.test(String(got)), `value ${JSON.stringify(v)} produced ${got}`);
  }
});

test("very long values behave: no throw, no catastrophic time, null", () => {
  for (const v of ["a".repeat(1_000_000), "1".repeat(100_000) + ":80", "[" + ":".repeat(100_000) + "]:80", "[" + "1:".repeat(50_000) + "]:80"]) {
    const t0 = performance.now();
    assert.equal(cf(v), null);
    assert.ok(performance.now() - t0 < 500, "slow parse");
  }
});

test("a valid-looking prefix followed by a non-numeric 'port' is rejected, not trusted", () => {
  assert.equal(cf("203.0.113.7:junk:more"), null);
  assert.equal(cf("203.0.113.7:123456"), null, "port longer than 5 digits");
});

test("IPv4-mapped, zone id and embedded-v4 IPv6 forms", () => {
  assert.equal(cf("[::ffff:203.0.113.7]:80"), "203.0.113.7");
  assert.equal(cf("[fe80::1%eth0]:80"), cf("[fe80::1]:80"));
  assert.equal(normalizeIp("2001:db8::"), "2001:0db8:0000:0000::/64");
  assert.equal(normalizeIp("::1"), "0000:0000:0000:0000::/64"); // loopback collapses into one /64 bucket
});

test("production: no CloudFront header means null no matter what other headers say", () => {
  for (const h of [{ "x-forwarded-for": "1.2.3.4" }, { "x-real-ip": "1.2.3.4" }, { "forwarded": "for=1.2.3.4" }, { "true-client-ip": "1.2.3.4" }, { "cf-connecting-ip": "1.2.3.4" }, {}]) {
    assert.equal(prod(h), null, JSON.stringify(h));
  }
});

test("production: forged XFF cannot change the bucket when a valid CloudFront header is present", () => {
  const a = cf("203.0.113.7:1", { "x-forwarded-for": "1.1.1.1" });
  const b = cf("203.0.113.7:1", { "x-forwarded-for": "2.2.2.2, 3.3.3.3" });
  assert.equal(a, b);
  assert.equal(a, "203.0.113.7");
});

test("duplicate CloudFront-Viewer-Address headers are comma-joined by Headers; first valid value wins, a bad first value gives null", () => {
  const h = new Headers(); h.append("cloudfront-viewer-address", "203.0.113.7:1"); h.append("cloudfront-viewer-address", "8.8.8.8:2");
  const prev = process.env.NODE_ENV; process.env.NODE_ENV = "production";
  try {
    assert.equal(getClientIp(h), "203.0.113.7");
    const h2 = new Headers(); h2.append("cloudfront-viewer-address", "junk"); h2.append("cloudfront-viewer-address", "8.8.8.8:2");
    assert.equal(getClientIp(h2), null);
  } finally { process.env.NODE_ENV = prev; }
});

test("non-production: only the FIRST x-forwarded-for entry is used; invalid first entry gives null", () => {
  const prev = process.env.NODE_ENV; process.env.NODE_ENV = "development";
  try {
    assert.equal(getClientIp(new Headers({ "x-forwarded-for": "198.51.100.5, 6.6.6.6" })), "198.51.100.5");
    assert.equal(getClientIp(new Headers({ "x-forwarded-for": "junk, 198.51.100.5" })), null);
    assert.equal(getClientIp(new Headers({ "x-forwarded-for": "" })), null);
  } finally { process.env.NODE_ENV = prev; }
});

test("NODE_ENV=test (anything but production) trusts x-forwarded-for: documents the fail-open default", () => {
  const prev = process.env.NODE_ENV; process.env.NODE_ENV = "staging";
  try { assert.equal(getClientIp(new Headers({ "x-forwarded-for": "198.51.100.5" })), "198.51.100.5"); }
  finally { process.env.NODE_ENV = prev; }
});
