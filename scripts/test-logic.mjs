// Focused checks for logic that has no test runner in the repo: node --test scripts/test-logic.mjs
// (Node 22.18+/24 runs the .ts sources directly.)
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.UPSTASH_REDIS_REST_URL = "https://example.invalid";
process.env.UPSTASH_REDIS_REST_TOKEN = "unused";
const { getClientIp } = await import("../src/lib/ratelimit.ts");
const { EventSchema, MAX_EVENT_BODY_BYTES } = await import("../src/lib/analyticsEvent.ts");

const withEnv = (nodeEnv, fn) => {
  const prev = process.env.NODE_ENV;
  process.env.NODE_ENV = nodeEnv;
  try { fn(); } finally { process.env.NODE_ENV = prev; }
};
const h = (headers) => new Headers(headers);

test("getClientIp: CloudFront-Viewer-Address is parsed (IPv4, IPv6, port stripped)", () => {
  withEnv("production", () => {
    assert.equal(getClientIp(h({ "cloudfront-viewer-address": "203.0.113.9:44321" })), "203.0.113.9");
    assert.equal(getClientIp(h({ "cloudfront-viewer-address": "[2001:db8:1:2:3:4:5:6]:44321" })), "2001:0db8:0001:0002::/64");
    assert.equal(getClientIp(h({ "cloudfront-viewer-address": "[::ffff:198.51.100.7]:80" })), "198.51.100.7");
  });
});

test("getClientIp: spoofed x-forwarded-for / x-real-ip are ignored in production", () => {
  withEnv("production", () => {
    assert.equal(getClientIp(h({ "x-forwarded-for": "1.2.3.4" })), null);
    assert.equal(getClientIp(h({ "x-real-ip": "1.2.3.4" })), null);
    assert.equal(
      getClientIp(h({ "cloudfront-viewer-address": "203.0.113.9:1", "x-forwarded-for": "1.2.3.4" })),
      "203.0.113.9",
    );
  });
});

test("getClientIp: malformed CloudFront header yields null, never the forwarded value", () => {
  withEnv("production", () => {
    for (const bad of ["not-an-ip:1", "[::1", "999.1.1.1:5", "<script>:1"]) {
      assert.equal(getClientIp(h({ "cloudfront-viewer-address": bad, "x-forwarded-for": "1.2.3.4" })), null, bad);
    }
  });
});

test("getClientIp: outside production falls back to the first valid x-forwarded-for entry", () => {
  withEnv("development", () => {
    assert.equal(getClientIp(h({ "x-forwarded-for": "198.51.100.5, 10.0.0.1" })), "198.51.100.5");
    assert.equal(getClientIp(h({ "x-forwarded-for": "garbage" })), null);
    assert.equal(getClientIp(h({})), null);
  });
});

test("EventSchema: accepts well-formed events", () => {
  assert.ok(EventSchema.safeParse({ name: "hero_sample_clicked" }).success);
  assert.ok(EventSchema.safeParse({ name: "Welcome: closed.v2 x", props: { a: "x", b: 1, c: true } }).success);
});

test("EventSchema: rejects bad names, nested/oversized props", () => {
  const bad = [
    { name: "" },
    { name: "x".repeat(65) },
    { name: "bad<name>" },
    { name: "ok", props: { a: { nested: 1 } } },
    { name: "ok", props: { a: null } },
    { name: "ok", props: { a: "x".repeat(201) } },
    { name: "ok", props: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, i])) },
  ];
  for (const event of bad) assert.equal(EventSchema.safeParse(event).success, false, JSON.stringify(event).slice(0, 60));
  assert.equal(MAX_EVENT_BODY_BYTES, 2048);
});

test("getClientIp: every CloudFront-Viewer-Address form (IPv4:port, [v6]:port, bare v6, v6 with trailing :port)", () => {
  withEnv("production", () => {
    const ip = (value) => getClientIp(h({ "cloudfront-viewer-address": value }));
    assert.equal(ip("203.0.113.9:44321"), "203.0.113.9");
    assert.equal(ip("203.0.113.9"), "203.0.113.9");
    assert.equal(ip("[2001:db8::1]:44321"), "2001:0db8:0000:0000::/64");
    assert.equal(ip("[2001:db8::1]"), "2001:0db8:0000:0000::/64");
    assert.equal(ip("2001:db8::1"), "2001:0db8:0000:0000::/64"); // bare IPv6, no port
    assert.equal(ip("2001:db8:0:0:0:0:0:1:443"), "2001:0db8:0000:0000::/64"); // unbracketed v6 + trailing :port
    assert.equal(ip("2001:db8:0:0:0:0:1:443"), "2001:0db8:0000:0000::/64"); // valid on its own, so read as an address
    assert.equal(ip("2001:db8::1:44321"), "2001:0db8:0000:0000::/64");
  });
});

test("getClientIp: ALLOW_UNTRUSTED_CLIENT_IP opts production into the x-forwarded-for fallback, else 127.0.0.1", () => {
  process.env.ALLOW_UNTRUSTED_CLIENT_IP = "true";
  try {
    withEnv("production", () => {
      assert.equal(getClientIp(h({ "x-forwarded-for": "198.51.100.5" })), "198.51.100.5");
      assert.equal(getClientIp(h({})), "127.0.0.1");
      assert.equal(getClientIp(h({ "cloudfront-viewer-address": "203.0.113.9:1" })), "203.0.113.9");
    });
  } finally { delete process.env.ALLOW_UNTRUSTED_CLIENT_IP; }
  withEnv("production", () => assert.equal(getClientIp(h({})), null));
});

test("getClientIp: the missing-IP warning is one JSON line and rate limited to once a minute", () => {
  const lines = [];
  const origLog = console.log;
  const origNow = Date.now;
  let now = origNow() + 10 * 60_000; // far enough past any warning another test may have logged
  Date.now = () => now;
  console.log = (l) => lines.push(l);
  try {
    withEnv("production", () => {
      for (let i = 0; i < 5; i++) getClientIp(h({}), "/api/photo");
      assert.equal(lines.length, 1, "five misses inside a minute produce exactly one warning");
      now += 59_000;
      getClientIp(h({}), "/api/photo");
      assert.equal(lines.length, 1, "still inside the minute");
      now += 2_000;
      getClientIp(h({}), "/api/staticmap");
      assert.equal(lines.length, 2, "a new warning after a minute");
    });
  } finally { console.log = origLog; Date.now = origNow; }
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.name, "client_ip_missing");
  assert.equal(entry.level, "warn");
  assert.equal(entry.path, "/api/photo");
  assert.equal(JSON.parse(lines[1]).path, "/api/staticmap");
});

test("readBodyLimited: a client that disconnects mid-upload returns null and logs one warning, not an error", async () => {
  const { readBodyLimited } = await import("../src/lib/readBody.ts");
  const aborted = new ReadableStream({
    start(c) { c.enqueue(new TextEncoder().encode("par")); },
    pull() { throw Object.assign(new TypeError("terminated"), { code: "ECONNRESET" }); },
  });
  const warns = [];
  const errors = [];
  const [ow, oe] = [console.warn, console.error];
  console.warn = (l) => warns.push(l);
  console.error = (l) => errors.push(l);
  try {
    assert.equal(await readBodyLimited(new Request("http://x.test/", { method: "POST", body: aborted, duplex: "half" }), 100), null);
  } finally { console.warn = ow; console.error = oe; }
  assert.equal(errors.length, 0);
  assert.equal(warns.length, 1);
  assert.equal(JSON.parse(warns[0]).name, "request_body_aborted");
});

test("readBodyLimited: small, oversize with Content-Length, oversize chunked, and exact limit", async () => {
  const { readBodyLimited } = await import("../src/lib/readBody.ts");
  const post = (body, headers = {}) => new Request("http://x.test/", { method: "POST", body, headers, duplex: "half" });
  assert.equal(await readBodyLimited(post("hello"), 10), "hello");
  assert.equal(await readBodyLimited(post("a".repeat(10)), 10), "a".repeat(10));
  assert.equal(await readBodyLimited(post("a".repeat(11)), 10), null);
  assert.equal(await readBodyLimited(post(null), 10), "");
  // Content-Length declared too large: rejected before any read.
  let pulled = 0;
  const lying = new ReadableStream({ pull(c) { pulled++; c.enqueue(new TextEncoder().encode("x")); } });
  assert.equal(await readBodyLimited(post(lying, { "content-length": "999999" }), 10), null);
  assert.ok(pulled <= 1, "body must not be consumed when Content-Length already exceeds the limit (1 = the stream's own prefetch)");
  // Chunked / no Content-Length: the read is cut off and the stream cancelled, not buffered to the end.
  let cancelled = false;
  let sent = 0;
  const endless = new ReadableStream({
    pull(c) { sent++; c.enqueue(new Uint8Array(1024)); },
    cancel() { cancelled = true; },
  });
  assert.equal(await readBodyLimited(post(endless), 4096), null);
  assert.ok(cancelled, "stream must be cancelled once the limit is passed");
  assert.ok(sent < 20, `read ${sent} KiB past a 4 KiB limit`);
  // Content-Length lies low but the body is larger: still capped.
  assert.equal(await readBodyLimited(post("a".repeat(50), { "content-length": "5" }), 10), null);
});

test("log: reportError keeps only name, code and first message line for Prisma errors; console patch emits one line", async () => {
  const { describeError, installJsonConsole } = await import("../src/lib/log.ts");
  class PrismaClientKnownRequestError extends Error { constructor(m) { super(m); this.name = "PrismaClientKnownRequestError"; this.code = "P2002"; } }
  const d = describeError(new PrismaClientKnownRequestError("Invalid `prisma.user.create()` invocation:\n\n  data: { email: 'secret@example.com' }"));
  assert.equal(d.name, "PrismaClientKnownRequestError");
  assert.equal(d.code, "P2002");
  assert.equal(d.msg, "Invalid `prisma.user.create()` invocation:");
  assert.ok(!JSON.stringify(d).includes("secret@example.com"));

  const out = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error };
  console.log = console.info = console.warn = console.error = (l) => out.push(l);
  try {
    installJsonConsole();
    console.error("boom", new Error("multi\nline"));
    console.warn({ a: 1, b: "x\ny" });
    console.log('{"level":"info","msg":"already structured","ts":"2026-01-01T00:00:00.000Z"}');
    console.log('{"level":"info","msg":"looks structured but has no ts or name"}');
  } finally { Object.assign(console, saved); }
  assert.equal(out.length, 4);
  for (const line of out) assert.ok(!line.includes("\n"), "one line per call");
  const [err, warn, structured] = out.slice(0, 3).map((l) => JSON.parse(l));
  assert.equal(err.level, "error");
  assert.match(err.msg, /^boom Error: multi/);
  assert.match(err.stack, /Error: multi\nline/);
  assert.equal(warn.level, "warn");
  assert.equal(structured.msg, "already structured");
  assert.equal(out[2], '{"level":"info","msg":"already structured","ts":"2026-01-01T00:00:00.000Z"}', "structured lines are not re-wrapped");
  assert.match(JSON.parse(out[3]).msg, /^\{"level":"info"/, "a JSON-looking string without ts or name is treated as plain text");
});

test("log: logEvent output containing U+2028 / U+2029 stays one structured line; console.debug is patched too", async () => {
  const { logEvent, installJsonConsole } = await import("../src/lib/log.ts");
  const out = [];
  const saved = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  console.log = console.info = console.warn = console.error = console.debug = (l) => out.push(l);
  try {
    delete globalThis[Symbol.for("travalbee.console.patched")]; // an earlier test in this process already installed the patch
    installJsonConsole();
    logEvent("sep_test", { text: "a" + String.fromCharCode(0x2028) + "b" + String.fromCharCode(0x2029) + "c" });
    console.debug("debug\nmultiline");
  } finally { Object.assign(console, saved); }
  assert.equal(out.length, 2);
  const [event, debug] = out.map((l) => JSON.parse(l));
  assert.equal(event.name, "sep_test", "the structured line passed through instead of being wrapped as plain text");
  assert.equal(event.text, "a" + String.fromCharCode(0x2028) + "b" + String.fromCharCode(0x2029) + "c");
  assert.ok(!out[0].includes(String.fromCharCode(0x2028)) && !out[0].includes(String.fromCharCode(0x2029)), "no raw separator in the line");
  assert.equal(debug.msg, "debug\nmultiline");
});

test("withTimeout: a fast promise passes, a slow one rejects, and the timer never keeps the process alive", async () => {
  const { withTimeout } = await import("../src/lib/ratelimit.ts");
  assert.equal(await withTimeout(Promise.resolve("ok"), 1000), "ok");
  await assert.rejects(withTimeout(new Promise((r) => setTimeout(r, 300)), 20), /timeout/);
  await assert.rejects(withTimeout(Promise.reject(new Error("boom")), 1000), /boom/, "the work's own rejection comes through");
});

test("limitFailOpen: passes the limiter's answer, fails open on errors and on Upstash's own timeout, one warning a minute", async () => {
  const { limitFailOpen } = await import("../src/lib/ratelimit.ts");
  const lines = [];
  const origLog = console.log; const origNow = Date.now;
  console.log = (l) => lines.push(JSON.parse(l));
  let now = origNow() + 10 * 60_000; // past any warning made by an earlier test
  Date.now = () => now;
  const limiter = (result) => ({ limit: async () => { if (result instanceof Error) throw result; return result; } });
  try {
    assert.equal(await limitFailOpen(limiter({ success: true }), "k"), true);
    assert.equal(await limitFailOpen(limiter({ success: false }), "k"), false, "a real refusal stays a refusal");
    assert.equal(lines.length, 0, "no warning while Redis answers");
    assert.equal(await limitFailOpen(limiter(new TypeError("fetch failed")), "k"), true, "Redis down: let it through");
    assert.equal(await limitFailOpen(limiter(new TypeError("fetch failed")), "k"), true);
    assert.equal(lines.length, 1, "throttled to one warning per minute");
    assert.deepEqual([lines[0].name, lines[0].level, lines[0].reason], ["ratelimit_unavailable", "warn", "TypeError"]);
    now += 61_000;
    // Upstash gives up by itself after its configured timeout and answers success:true, reason "timeout".
    assert.equal(await limitFailOpen(limiter({ success: true, reason: "timeout" }), "k"), true);
    assert.equal(lines.length, 2, "the timeout answer is logged like an outage");
    assert.equal(lines[1].reason, "timeout");
  } finally { console.log = origLog; Date.now = origNow; }
});
