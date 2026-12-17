// QA round 2 additions. Run: node --test scripts/test-qa2.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";

process.env.UPSTASH_REDIS_REST_URL = "https://example.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "unused";
const { getClientIp } = await import("../src/lib/ratelimit.ts");
const { readBodyLimited } = await import("../src/lib/readBody.ts");

const withEnv = (env, fn) => {
  const prev = { NODE_ENV: process.env.NODE_ENV, A: process.env.ALLOW_UNTRUSTED_CLIENT_IP };
  process.env.NODE_ENV = env.NODE_ENV;
  if (env.ALLOW === undefined) delete process.env.ALLOW_UNTRUSTED_CLIENT_IP; else process.env.ALLOW_UNTRUSTED_CLIENT_IP = env.ALLOW;
  try { return fn(); } finally {
    process.env.NODE_ENV = prev.NODE_ENV;
    if (prev.A === undefined) delete process.env.ALLOW_UNTRUSTED_CLIENT_IP; else process.env.ALLOW_UNTRUSTED_CLIENT_IP = prev.A;
  }
};
const post = (body, headers = {}) => new Request("http://x.test/", { method: "POST", body, headers, duplex: "half" });

// ── readBodyLimited boundaries (kills the `declared >= maxBytes` mutant) ─────────────────────────
test("readBodyLimited: Content-Length exactly at the limit is accepted, limit+1 is rejected", async () => {
  assert.equal(await readBodyLimited(post("a".repeat(10), { "content-length": "10" }), 10), "a".repeat(10));
  assert.equal(await readBodyLimited(post("a".repeat(10), { "content-length": "11" }), 10), null);
});

test("readBodyLimited: multi-byte characters split across chunks decode intact; limit counts bytes not chars", async () => {
  const bytes = new TextEncoder().encode("héllo wörld ✈"); // multi-byte
  const stream = new ReadableStream({ start(c) { for (let i = 0; i < bytes.length; i++) c.enqueue(bytes.subarray(i, i + 1)); c.close(); } });
  assert.equal(await readBodyLimited(post(stream), 1000), "héllo wörld ✈");
  assert.equal(await readBodyLimited(post("é".repeat(6)), 11), null, "6 chars = 12 bytes > 11");
});

test("readBodyLimited: garbage Content-Length values do not bypass the streaming cap", async () => {
  for (const cl of ["abc", "-5", "NaN", "1e400"]) {
    assert.equal(await readBodyLimited(post("a".repeat(50), { "content-length": cl }), 10), null, cl);
  }
});

// ── getClientIp ──────────────────────────────────────────────────────────────────────────────
test("getClientIp (production): XFF, x-real-ip and CF-Connecting-IP are never trusted", () => {
  for (const h of [{ "x-forwarded-for": "6.6.6.6" }, { "x-real-ip": "6.6.6.6" }, { "cf-connecting-ip": "6.6.6.6" }, { "x-forwarded-for": "6.6.6.6", "x-real-ip": "7.7.7.7" }]) {
    assert.equal(withEnv({ NODE_ENV: "production" }, () => getClientIp(new Headers(h))), null);
  }
});

test("getClientIp (production): a CloudFront header present but invalid never falls through to XFF, even with the opt-in", () => {
  const h = new Headers({ "cloudfront-viewer-address": "garbage", "x-forwarded-for": "6.6.6.6" });
  assert.equal(withEnv({ NODE_ENV: "production" }, () => getClientIp(h)), null);
  assert.equal(withEnv({ NODE_ENV: "production", ALLOW: "true" }, () => getClientIp(h)), null);
});

test("getClientIp (production + opt-in): valid XFF used, garbage XFF and no header give 127.0.0.1; any other opt-in value is off", () => {
  assert.equal(withEnv({ NODE_ENV: "production", ALLOW: "true" }, () => getClientIp(new Headers({ "x-forwarded-for": "198.51.100.4, 6.6.6.6" }))), "198.51.100.4");
  assert.equal(withEnv({ NODE_ENV: "production", ALLOW: "true" }, () => getClientIp(new Headers({ "x-forwarded-for": "not-an-ip" }))), "127.0.0.1");
  assert.equal(withEnv({ NODE_ENV: "production", ALLOW: "true" }, () => getClientIp(new Headers())), "127.0.0.1");
  for (const v of ["1", "TRUE", "yes", ""]) {
    assert.equal(withEnv({ NODE_ENV: "production", ALLOW: v }, () => getClientIp(new Headers({ "x-forwarded-for": "198.51.100.4" }))), null, JSON.stringify(v));
  }
});

test("getClientIp: IPv6 header forms from CloudFront all land in the same /64 bucket", () => {
  const forms = ["[2001:db8:1:2:3:4:5:6]:443", "2001:db8:1:2:3:4:5:6", "2001:db8:1:2:3:4:5:6:443", "[2001:DB8:1:2::9]:1", "2001:db8:1:2::9"];
  const got = new Set(forms.map((f) => withEnv({ NODE_ENV: "production" }, () => getClientIp(new Headers({ "cloudfront-viewer-address": f })))));
  assert.equal(got.size, 1, [...got].join(" | "));
});

test("getClientIp: IPv4-mapped IPv6 collapses to the IPv4 key", () => {
  const ip = withEnv({ NODE_ENV: "production" }, () => getClientIp(new Headers({ "cloudfront-viewer-address": "[::ffff:203.0.113.9]:5000" })));
  assert.equal(ip, "203.0.113.9");
});

// ── middleware matcher: which routes bypass the session middleware ───────────────────────────────────────────
test("middleware matcher: session-free routes are excluded, everything that may use a session is included", () => {
  const require = createRequire(import.meta.url);
  const { pathToRegexp } = require("next/dist/compiled/path-to-regexp");
  const src = readFileSync(new URL("../src/middleware.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("matcher: ["), src.indexOf("],", src.indexOf("matcher: [")));
  const sources = [...block.matchAll(/^\s*'(.*)',?\s*$/gm)].map((m) => m[1].replace(/\\\\/g, "\\"));
  assert.equal(sources.length, 1);
  const res = sources.map((s) => pathToRegexp(s));
  const hit = (p) => res.some((r) => r.test(p));
  const excluded = ["/api/health", "/api/ready", "/api/events", "/api/analytics/pageview", "/api/support", "/api/photo", "/api/staticmap", "/api/stripe/webhook",
    "/api/webhooks/anything", "/api/cron/cleanup", "/api/cron/news", "/_next/static/x.js", "/favicon.ico",
    // never a Set-Cookie on the CloudFront-cached /news pages; the auth routes manage their own cookies
    "/news", "/news/x", "/api/auth", "/api/auth/sign-up", "/api/auth/google/start", "/sitemap.xml", "/robots.txt", "/sw.js"];
  const included = ["/", "/trips", "/trips/abc", "/dashboard", "/curate", "/pricing", "/shared/abc", "/admin/metrics",
    "/api/itinerary-stream", "/api/trips", "/api/trips/abc", "/api/generations/abc", "/api/stripe/checkout", "/api/stripe/portal", "/api/user/profile",
    // lookalikes must not slip through the exclusion
    "/api/auth/session", "/api/auth/sign-out", "/api/events/x", "/api/health/x", "/api/photos", "/api/support2", "/api/stripe/webhook/x", "/api/webhooks/a/b", "/api/cron/a/b", "/api/cron"];
  for (const p of excluded) assert.equal(hit(p), false, `${p} should bypass the session middleware`);
  for (const p of included) assert.equal(hit(p), true, `${p} should run the session middleware`);
});

// ── console patch: every emitted line is a single line (production, subprocess) ─────────────
const run = (code) => spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, NODE_ENV: "production" }, cwd: new URL("..", import.meta.url) });

test("console patch: Error with newlines, circular objects, and Prisma-like errors are all one JSON line", () => {
  const r = run(`
    const { installJsonConsole } = await import("./src/lib/log.ts");
    installJsonConsole();
    class PrismaClientKnownRequestError extends Error { constructor(m){ super(m); this.name = "PrismaClientKnownRequestError"; this.code = "P2002"; } }
    const circ = { a: 1 }; circ.self = circ;
    console.error("x", new Error("a\\nb\\r\\nc"));
    console.log(circ);
    console.warn("multi\\nline\\ttab\\u2028sep");
    console.error(new PrismaClientKnownRequestError("\\nInvalid invocation\\n data: { email: 'victim@example.com' }"));
    console.error("Unhandled", { toString() { throw new Error("nope"); } });
  `);
  const lines = (r.stdout + r.stderr).split("\n").filter(Boolean);
  assert.ok(lines.length >= 5, r.stderr);
  for (const l of lines) { assert.doesNotThrow(() => JSON.parse(l), l); }
  assert.ok(!(r.stdout + r.stderr).includes("victim@example.com"));
});

// A string that merely looks structured must not be passed through: an embedded newline or user-controlled
// text could otherwise forge or split log events.
test("console patch: a JSON-looking string containing a raw newline is still emitted as one line", () => {
  const r = run(`
    const { installJsonConsole } = await import("./src/lib/log.ts");
    installJsonConsole();
    console.log('{"level":"info",\\n"msg":"forged"}');
  `);
  const lines = r.stdout.split("\n").filter(Boolean);
  assert.equal(lines.length, 1, JSON.stringify(r.stdout));
});
