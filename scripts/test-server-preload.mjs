// src/preload/server-preload.cjs against a real http server in a child process: node --test scripts/test-server-preload.mjs
// The child server buffers every request body in memory, as Next does for requests that reach middleware.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const GUARD = fileURLToPath(new URL("../src/preload/server-preload.cjs", import.meta.url));
const MB = 1024 * 1024;

const SERVER = `
  const http = require("node:http");
  if (process.env.TIME_SCALE) { // run the guard's clock faster, so its 10 s / 30 s body timers fit in a test
    const real = Date.now, t0 = real();
    Date.now = () => t0 + (real() - t0) * Number(process.env.TIME_SCALE);
  }
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    // Only some paths may carry a big body, so the held / early routes live under /itinerary?m=hold|early.
    const path = (u.pathname.toLowerCase() === "/itinerary" && u.searchParams.has("m") ? "/" + u.searchParams.get("m") : u.pathname).toLowerCase();
    if (path === "/rss") return res.end(String(process.memoryUsage().rss));
    if (path.startsWith("/news") && !path.startsWith("/newsletter")) {
      res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400");
      if (u.searchParams.has("cookie")) res.setHeader("Set-Cookie", "a=b");
      if (u.searchParams.has("explicit")) return res.writeHead(500, { "Cache-Control": "public, s-maxage=3600" }), res.end("x");
      res.statusCode = Number(u.searchParams.get("status") ?? 200);
      return res.end("news");
    }
    if (path === "/newsletter") { res.statusCode = Number(u.searchParams.get("status") ?? 200); res.setHeader("Cache-Control", "public, s-maxage=3600, stale-while-revalidate=86400"); return res.end("n"); }
    if (path === "/hold") { globalThis.keep ??= []; req.on("data", (c) => globalThis.keep.push(c)); return; } // buffers and never answers, like Next
    if (path === "/early") return res.end("early"); // answers without reading the body
    if (path === "/abort-noise") {
      // What Node produces when a client drops a request: raised from its HTTP server code.
      for (let i = 0; i < 50; i++) console.error(Object.assign(new Error("aborted"), { code: "ECONNRESET", stack: "Error: aborted\\n    at abortIncoming (node:_http_server:766:17)" }));
      // The same message and code from an OUTBOUND client (AWS SDK, Stripe) is a real failure.
      console.error(Object.assign(new Error("aborted"), { code: "ECONNRESET", stack: "Error: aborted\\n    at Socket.socketCloseListener (node:_http_client:468:19)" }));
      console.error("user %s did %d things", "ann", 3);
      console.error(new Error("a real failure"));
      return res.end("ok");
    }
    if (path === "/log") { console.log("two\\nlines"); return res.end("ok"); }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => res.end("got " + Buffer.concat(chunks).length));
  });
  server.listen(0, "127.0.0.1", () => console.error("PORT " + server.address().port));
`;

async function start(env = {}) {
  const child = spawn(process.execPath, ["--require", GUARD, "-e", SERVER], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d; });
  const port = await new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (d) => { err += d; const m = /PORT (\d+)/.exec(err); if (m) resolve(Number(m[1])); });
    child.on("exit", () => reject(new Error("server exited: " + err)));
  });
  return { child, port, logs: () => stdout.split("\n").filter(Boolean), stop: () => child.kill() };
}

/** POST `bytes` to the server. Resolves { status, body } or { destroyed: true, sent }. */
function post(port, bytes, { chunked = false, path = "/", headersOnly = false, headers: extra = {} } = {}) {
  return new Promise((resolve) => {
    const headers = { ...extra, ...(chunked ? {} : { "content-length": String(bytes) }) };
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers, agent: false }, (res) => {
      let body = "";
      res.on("data", (d) => { body += d; });
      res.on("end", () => resolve({ status: res.statusCode, body }));
    });
    let sent = 0;
    req.on("error", () => resolve({ destroyed: true, sent }));
    const chunk = Buffer.alloc(64 * 1024, 0x61);
    const step = () => {
      while (sent < bytes) {
        const n = Math.min(chunk.length, bytes - sent);
        const ok = req.write(n === chunk.length ? chunk : chunk.subarray(0, n));
        sent += n;
        if (!ok) return void req.once("drain", step);
      }
      req.end();
    };
    if (headersOnly) req.flushHeaders();
    else step();
  });
}

const get = (port, path) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port, path, agent: false }, (res) => {
    let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve(b));
  }).on("error", reject);
});

let srv;
before(async () => { srv = await start(); });
after(() => srv.stop());

test("legitimate traffic: small bodies anywhere, save-sized bodies (up to 1,000,000 bytes) on /itinerary, content-length and chunked", async () => {
  for (const [path, bytes] of [["/", 10 * 1024], ["/", 60 * 1024], ["/itinerary", 10 * 1024], ["/itinerary", 900_000], ["/itinerary", 1_000_000], ["/api/stripe/webhook", 500 * 1024]]) {
    for (const chunked of [false, true]) {
      const r = await post(srv.port, bytes, { chunked, path });
      assert.equal(r.status, 200, `${path} ${bytes} chunked=${chunked}`);
      assert.equal(r.body, `got ${bytes}`);
    }
  }
});

test("per-path caps: an unlisted path takes at most 64 KB, a small route its own cap, and nothing takes more than 1 MiB", async () => {
  assert.equal((await post(srv.port, 100 * 1024, { path: "/" })).destroyed, true, "100 KB declared to an unlisted path");
  assert.equal((await post(srv.port, 100 * 1024, { path: "/api/trips" })).destroyed, true);
  assert.equal((await post(srv.port, 100 * 1024, { path: "/api/itinerary-stream" })).destroyed, true);
  assert.equal((await post(srv.port, 3 * 1024, { path: "/api/events" })).destroyed, true, "events is capped at 2 KB");
  assert.equal((await post(srv.port, 2 * 1024, { path: "/api/events" })).status, 200);
  assert.equal((await post(srv.port, 5 * 1024, { path: "/api/analytics/pageview" })).destroyed, true, "page views are capped at 4 KB");
  assert.equal((await post(srv.port, 4 * 1024, { path: "/api/analytics/pageview" })).status, 200);
  assert.equal((await post(srv.port, 20 * 1024, { path: "/api/support" })).destroyed, true, "support is capped at 16 KB");
  assert.equal((await post(srv.port, 1_100_000, { path: "/itinerary" })).destroyed, true, "the save action is capped at 1 MiB");
  assert.equal((await post(srv.port, 600 * 1024, { path: "/api/stripe/webhook" })).destroyed, true, "webhooks are capped at 512 KB");
  assert.equal((await post(srv.port, 100 * 1024, { path: "/itinerary?x=1" })).status, 200, "a query string does not change the path");
  assert.equal((await post(srv.port, 100 * 1024, { path: "/itinerary/" })).status, 200, "nor does a trailing slash");
});

test("bodiless requests and keep-alive reuse are untouched", async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const once = (method) => new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: srv.port, path: "/", method, agent }, (res) => {
      let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve(b));
    });
    req.on("error", reject);
    req.end(method === "POST" ? "x".repeat(1000) : undefined);
  });
  assert.equal(await once("GET"), "got 0");
  assert.equal(await once("POST"), "got 1000");
  assert.equal(await once("GET"), "got 0");
  agent.destroy();
});

test("declared Content-Length over the limit is destroyed before any body is sent", async () => {
  const r = await post(srv.port, 500 * MB, { headersOnly: true });
  assert.equal(r.destroyed, true);
  assert.equal(r.sent, 0);
});

test("over-limit chunked upload is cut off at the cap (memory stays flat)", async () => {
  const before = Number(await get(srv.port, "/rss"));
  const r = await post(srv.port, 600 * MB, { chunked: true });
  assert.equal(r.destroyed, true);
  assert.ok(r.sent < 40 * MB, `client managed to send ${r.sent} bytes`);
  const after = Number(await get(srv.port, "/rss"));
  assert.ok(after - before < 60 * MB, `rss grew by ${((after - before) / MB).toFixed(0)} MB`);
});

test("over-limit upload with a real Content-Length is cut off the same way", async () => {
  const r = await post(srv.port, 600 * MB);
  assert.equal(r.destroyed, true);
  assert.ok(r.sent < 5 * MB, `client managed to send ${r.sent} bytes`); // a few writes are buffered before the reset arrives
});

test("destroyed connections log one JSON warning per second at most, with a suppressed count", async () => {
  const s = await start();
  try {
    await Promise.all(Array.from({ length: 20 }, () => post(s.port, 100 * MB, { headersOnly: true })));
    const rejected = s.logs().map((l) => JSON.parse(l)).filter((l) => l.name === "body_guard_rejected");
    assert.equal(rejected.length, 1);
    assert.equal(rejected[0].level, "warn");
    assert.equal(rejected[0].path, "/");
    await new Promise((r) => setTimeout(r, 1100));
    await post(s.port, 100 * MB, { headersOnly: true });
    const again = s.logs().map((l) => JSON.parse(l)).filter((l) => l.name === "body_guard_rejected");
    assert.equal(again.length, 2);
    assert.equal(again[1].suppressed, 19);
  } finally { s.stop(); }
});

test("BODY_GUARD_LIMIT changes the default cap; an invalid value falls back to 64 KB", async () => {
  const small = await start({ BODY_GUARD_LIMIT: "1000" });
  try {
    assert.equal((await post(small.port, 900)).status, 200);
    assert.equal((await post(small.port, 5000)).destroyed, true);
  } finally { small.stop(); }
  const bad = await start({ BODY_GUARD_LIMIT: "lots" });
  try {
    assert.equal((await post(bad.port, 60 * 1024)).status, 200);
    assert.equal((await post(bad.port, 100 * 1024)).destroyed, true);
  } finally { bad.stop(); }
});

test("production: the preload turns console output into single JSON lines before the app starts", async () => {
  const s = await start({ NODE_ENV: "production" });
  try {
    await get(s.port, "/log");
    const line = s.logs().map((l) => JSON.parse(l)).find((l) => l.msg === "two\nlines");
    assert.equal(line?.level, "info");
  } finally { s.stop(); }
});

test("/news: anything but a success or a 304, and anything that sets a cookie, is never shared-cacheable (any letter case)", async () => {
  const cc = (path) => new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port: srv.port, path, agent: false }, (res) => { res.resume(); res.on("end", () => resolve([res.statusCode, res.headers["cache-control"]])); }).on("error", reject);
  });
  const PUBLIC = "public, s-maxage=3600, stale-while-revalidate=86400";
  const NO = "private, no-store";
  assert.deepEqual(await cc("/news"), [200, PUBLIC]);
  assert.deepEqual(await cc("/news/spain?status=200"), [200, PUBLIC]);
  assert.deepEqual(await cc("/news?status=500"), [500, NO]);
  assert.deepEqual(await cc("/news/spain?status=404"), [404, NO]);
  assert.deepEqual(await cc("/news?status=503"), [503, NO]);
  assert.deepEqual(await cc("/NEWS?status=500"), [500, NO], "upper case: the config header rule matches case-insensitively");
  assert.deepEqual(await cc("/News/Spain?status=404"), [404, NO]);
  assert.deepEqual(await cc("/news?status=307"), [307, NO], "a redirect must not be shared either");
  assert.deepEqual(await cc("/news?status=304"), [304, PUBLIC], "a 304 keeps its validators and header");
  assert.deepEqual(await cc("/news?cookie=1"), [200, NO], "a 200 that sets a cookie is per visitor");
  assert.deepEqual(await cc("/newsletter?status=500"), [500, PUBLIC], "only /news and /news/* are affected");
});

// ── aggregate budget, stalled bodies, connection cap ─────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Opens `n` connections that each declare `declared` bytes and send `sent` of them, then wait. */
function holders(port, n, { sent, declared = sent + 10, path = "/itinerary?m=hold", viewer }) {
  const socks = [];
  const state = { closed: 0 };
  for (let i = 0; i < n; i++) {
    const sock = net.connect(port, "127.0.0.1", () => {
      sock.write(`POST ${path} HTTP/1.1\r\nHost: x\r\n${viewer ? `CloudFront-Viewer-Address: ${typeof viewer === "function" ? viewer(i) : viewer}:${40000 + i}\r\n` : ""}Content-Length: ${declared}\r\n\r\n`);
      sock.write(Buffer.alloc(sent, 0x61));
    });
    sock.on("error", () => {});
    sock.on("close", () => { state.closed++; });
    socks.push(sock);
  }
  return { socks, state, destroy: () => socks.forEach((x) => x.destroy()) };
}

test("aggregate budget: many connections that each stay under the per-request limit are cut off, and memory stays near the budget", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(8 * MB) });
  try {
    const rss0 = Number(await get(s.port, "/rss"));
    const attackers = holders(s.port, 60, { sent: Math.floor(0.9 * MB), viewer: (i) => `10.0.${i >> 8}.${i & 255}` }); // 54 MB of bodies if all were kept
    await sleep(2000);
    const rss1 = Number(await get(s.port, "/rss"));
    assert.ok(attackers.state.closed >= 50, `only ${attackers.state.closed} of 60 attackers were cut off`);
    assert.ok(rss1 - rss0 < 75 * MB, `rss grew by ${((rss1 - rss0) / MB).toFixed(0)} MB with an 8 MB budget (unbounded: 114 MB)`);
    const why = s.logs().map((l) => JSON.parse(l)).filter((l) => l.name === "body_guard_rejected").map((l) => l.why);
    assert.ok(why.length >= 1 && why.length <= 3, `expected a throttled warning, got ${why.length}`);
    const line = s.logs().map((l) => JSON.parse(l)).find((l) => l.name === "body_guard_rejected");
    assert.deepEqual([line.why, line.totalLimit], ["total", 8 * MB], "the log line of a budget rejection names the budget");
    attackers.destroy();
  } finally { s.stop(); }
});

test("aggregate budget: normal POSTs are served during the attack, and the budget is free again afterwards", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(8 * MB) });
  try {
    const attackers = holders(s.port, 20, { sent: Math.floor(0.9 * MB), viewer: (i) => `10.0.0.${i}` });
    await sleep(500);
    const during = await Promise.all(Array.from({ length: 30 }, () => post(s.port, 10 * 1024)));
    const ok = during.filter((r) => r.status === 200).length;
    assert.equal(ok, 30, `${30 - ok} legitimate POSTs failed while the attack was running`);
    assert.ok(Number(await get(s.port, "/rss")) > 0, "server still responsive");
    attackers.destroy();
    await sleep(300);
    // The attackers are gone: a fresh 0.9 MB body is accepted again (the counter did not leak).
    const again = holders(s.port, 2, { sent: Math.floor(0.9 * MB) });
    await sleep(500);
    assert.equal(again.state.closed, 0, "budget was not released after the attackers disconnected");
    again.destroy();
    assert.equal((await post(s.port, 900_000, { path: "/itinerary" })).status, 200);
  } finally { s.stop(); }
});

test("chunked bodies (size unknown) reserve the path's full cap; bodies up to 32 KB reserve nothing", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(4 * MB) });
  try {
    const chunked = Array.from({ length: 12 }, () => {
      const sock = net.connect(s.port, "127.0.0.1", () => sock.write("POST /itinerary?m=hold HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n400\r\n" + "a".repeat(1024) + "\r\n"));
      sock.on("error", () => {});
      sock.closedByServer = false;
      sock.on("close", () => { sock.closedByServer = true; });
      return sock;
    });
    await sleep(500);
    const admitted = chunked.filter((x) => !x.closedByServer).length;
    assert.equal(admitted, 4, "a 4 MB budget fits four 1 MiB reservations");
    // 200 small bodies at once: none of them is refused although the budget is spent.
    const small = await Promise.all(Array.from({ length: 200 }, () => post(s.port, 30 * 1024)));
    assert.equal(small.filter((r) => r.status === 200).length, 200);
    chunked.forEach((x) => x.destroy());
  } finally { s.stop(); }
});

test("a body larger than what is left of the budget is refused up front, small ones are not", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(1_500_000) });
  try {
    const a = holders(s.port, 1, { sent: 900_000, declared: 1_000_000 });
    await sleep(300);
    assert.equal((await post(s.port, 700_000, { path: "/itinerary" })).destroyed, true, "0.7 MB does not fit next to 1 MB in a 1.5 MB budget");
    assert.equal((await post(s.port, 50 * 1024)).status, 200);
    a.destroy();
  } finally { s.stop(); }
});

test("one viewer cannot pin the budget: its reservations stop at its own cap while another viewer's save-sized body is still served", async () => {
  const s = await start({ BODY_GUARD_VIEWER_LIMIT: String(2 * MB) });
  try {
    // Each connection comes from a different port of the same address, so the port must not matter.
    const attacker = holders(s.port, 6, { sent: 900_000, viewer: "198.51.100.7" });
    await sleep(500);
    assert.equal(attacker.state.closed, 4, "a 2 MB viewer cap fits two 0.9 MB bodies; the other four connections are destroyed");
    const own = await post(s.port, 900_000, { path: "/itinerary", headers: { "cloudfront-viewer-address": "198.51.100.7:1234" } });
    assert.equal(own.destroyed, true, "the pinned viewer's own save is refused");
    const other = await post(s.port, 900_000, { path: "/itinerary", headers: { "cloudfront-viewer-address": "203.0.113.9:4321" } });
    assert.equal(other.status, 200, "another viewer's save must still be served");
    const v6 = await post(s.port, 900_000, { path: "/itinerary", headers: { "cloudfront-viewer-address": "[2001:db8::1]:443" } });
    assert.equal(v6.status, 200, "an IPv6 viewer address is parsed too");
    const line = s.logs().map((l) => JSON.parse(l)).find((l) => l.name === "body_guard_rejected");
    assert.deepEqual([line.why, line.viewerLimit], ["viewer", 2 * MB]);
    attacker.destroy();
    await sleep(300);
    assert.equal((await post(s.port, 900_000, { path: "/itinerary", headers: { "cloudfront-viewer-address": "198.51.100.7:99" } })).status, 200, "the cap is released when the connections go");
  } finally { s.stop(); }
});

test("the per-viewer cap keys on the IPv4 address or the IPv6 /64, whatever form and port CloudFront sends", async () => {
  // A 1 MB viewer cap fits one 0.9 MB reservation per viewer: the second connection of the same viewer is destroyed.
  const s = await start({ BODY_GUARD_VIEWER_LIMIT: String(MB) });
  const hold = async (header) => {
    const sock = net.connect(s.port, "127.0.0.1", () => {
      sock.write(`POST /itinerary?m=hold HTTP/1.1\r\nHost: x\r\nCloudFront-Viewer-Address: ${header}\r\nContent-Length: 900010\r\n\r\n`);
      sock.write(Buffer.alloc(1000, 0x61));
    });
    sock.dead = false;
    sock.on("close", () => { sock.dead = true; });
    sock.on("error", () => {});
    await sleep(150);
    return sock;
  };
  const sameViewer = async (a, b) => {
    const first = await hold(a), second = await hold(b);
    const shared = !first.dead && second.dead;
    first.destroy(); second.destroy();
    await sleep(100);
    return shared;
  };
  try {
    assert.equal(await sameViewer("203.0.113.9:1111", "203.0.113.9:2222"), true, "IPv4 with different ports");
    assert.equal(await sameViewer("203.0.113.9:1111", "203.0.113.10:1111"), false, "different IPv4 addresses");
    assert.equal(await sameViewer("2001:db8::1:44321", "2001:db8::1:55555"), true, "unbracketed IPv6 with different ports");
    assert.equal(await sameViewer("[2001:db8:0:5::1]:44321", "[2001:db8:0:5::1]:55555"), true, "bracketed IPv6 with different ports");
    assert.equal(await sameViewer("[2001:db8:0:5::1]:44321", "2001:db8:0:5:aaaa:bbbb:cccc:dddd"), true, "two addresses of one /64, bracketed and not");
    assert.equal(await sameViewer("2001:db8:0:5::1", "2001:0db8:0000:0005:ffff::2"), true, "same /64 written differently (:: expansion)");
    assert.equal(await sameViewer("2001:db8:0:5::1", "2001:db8:0:6::1"), false, "a different /64 is a different viewer");
    assert.equal(await sameViewer("not-an-address", "also-bad"), true, "unparseable values fall back to the socket address (one viewer here)");
  } finally { s.stop(); }
});

test("a request answered early gives its reservation back at once, so a second holder is admitted", async () => {
  // 3 early-answered requests declare 1 MB each against a 2 MB budget; without the release on response close the
  // budget stays pinned by them (the app never reads their bodies) and the holders below are refused.
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(2 * MB) });
  try {
    const early = holders(s.port, 3, { sent: 10, declared: 1_000_000, path: "/itinerary?m=early" });
    await sleep(300);
    assert.equal(early.state.closed, 0, "early-answered requests are admitted");
    const held = holders(s.port, 3, { sent: 900_000, declared: 1_000_000 });
    await sleep(400);
    assert.equal(held.state.closed, 1, "two 1 MB holders fit a 2 MB budget; only the third is refused");
    early.destroy(); held.destroy();
  } finally { s.stop(); }
});

test("pipelining: the 9th unanswered request on one connection destroys it; keep-alive reuse, HEAD and OPTIONS are untouched", async () => {
  const s = await start();
  try {
    const hang = "POST /itinerary?m=hold HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\n\r\nx";
    const run = async (count) => {
      const sock = net.connect(s.port, "127.0.0.1", () => sock.write(hang.repeat(count)));
      let closed = false;
      sock.on("close", () => { closed = true; });
      sock.on("error", () => {});
      await sleep(300);
      sock.destroy();
      return closed;
    };
    assert.equal(await run(8), false, "8 unanswered requests are allowed");
    assert.equal(await run(9), true, "9 are not");
    const why = s.logs().map((l) => JSON.parse(l)).filter((l) => l.name === "body_guard_rejected").map((l) => l.why);
    assert.deepEqual(why, ["pipelined"]);
    // The counter drops when responses close: 200 sequential requests of every kind on ONE connection never trip it.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    for (let i = 0; i < 200; i++) {
      const method = ["GET", "HEAD", "OPTIONS", "POST"][i % 4];
      const status = await new Promise((resolve, reject) => {
        const r = http.request({ host: "127.0.0.1", port: s.port, path: "/", method, agent }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
        r.on("error", reject);
        r.end(method === "POST" ? "x" : undefined);
      });
      assert.equal(status, 200, `${method} #${i}`);
    }
    agent.destroy();
  } finally { s.stop(); }
});

test("Upgrade requests (WebSocket) are refused before the app sees them, with one throttled warning", async () => {
  const s = await start();
  try {
    const attempt = () => new Promise((resolve) => {
      const sock = net.connect(s.port, "127.0.0.1", () => sock.write("GET /socket HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"));
      let buf = "";
      sock.on("data", (d) => { buf += d; });
      sock.on("close", () => resolve(buf));
      sock.on("error", () => {});
    });
    for (let i = 0; i < 5; i++) assert.equal(await attempt(), "", "the app must not answer (a 500 would show up here)");
    const rejected = s.logs().map((l) => JSON.parse(l)).filter((l) => l.name === "body_guard_rejected");
    assert.equal(rejected.length, 1, "throttled to one line");
    assert.equal(rejected[0].why, "upgrade");
    assert.equal(rejected[0].path, "/socket");
    assert.equal((await post(s.port, 10)).status, 200, "the server is fine afterwards");
  } finally { s.stop(); }
});

test("a body that stalls for 10 s, or drags on for 30 s, is destroyed (clock sped up 20x)", async () => {
  const s = await start({ TIME_SCALE: "20" });
  try {
    // 1.9 MB declared as 2 MB, then silence: idle after 10 s virtual = 0.5 s real.
    const stalled = holders(s.port, 3, { sent: 500 * 1024 });
    // One byte at a time, never quite idle: killed by the 30 s total (1.5 s real).
    const trickle = net.connect(s.port, "127.0.0.1", () => {
      trickle.write("POST /hold HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n");
      const iv = setInterval(() => trickle.write("a"), 100); // 2 s virtual between bytes
      trickle.on("close", () => clearInterval(iv));
    });
    let trickleClosed = false;
    trickle.on("close", () => { trickleClosed = true; });
    trickle.on("error", () => {});
    await sleep(700);
    assert.equal(stalled.state.closed, 3, "stalled bodies were still held open after 10 s of silence");
    assert.equal(trickleClosed, false, "a body that is still making progress is not idle");
    await sleep(1500);
    assert.equal(trickleClosed, true, "a body unfinished after 30 s was not cut off");
    const why = s.logs().map((l) => JSON.parse(l)).filter((l) => l.name === "body_guard_rejected").map((l) => l.why);
    assert.ok(why.includes("idle"), JSON.stringify(why));
  } finally { s.stop(); }
});

test("a body that arrives after the app already answered is still cut off at the per-request limit", async () => {
  const sent = await new Promise((resolve) => {
    const sock = net.connect(srv.port, "127.0.0.1", () => {
      sock.write("GET /early HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n");
      let n = 0;
      const piece = Buffer.concat([Buffer.from("10000\r\n"), Buffer.alloc(65536, 0x61), Buffer.from("\r\n")]);
      const iv = setInterval(() => { for (let i = 0; i < 20; i++) { n += 65536; sock.write(piece); } }, 5);
      sock.on("close", () => { clearInterval(iv); resolve(n); });
      sock.on("error", () => {});
      setTimeout(() => { clearInterval(iv); sock.destroy(); resolve(n); }, 3000);
    });
  });
  assert.ok(sent < 40 * MB, `client managed to stream ${(sent / MB).toFixed(0)} MB`);
});

test("MAX_CONNECTIONS: connections beyond the cap are closed at once", async () => {
  const s = await start({ MAX_CONNECTIONS: "5" });
  try {
    const socks = Array.from({ length: 9 }, () => { const x = net.connect(s.port, "127.0.0.1"); x.on("error", () => {}); return x; });
    await sleep(500);
    const open = socks.filter((x) => !x.destroyed).length;
    socks.forEach((x) => x.destroy());
    assert.ok(open <= 5, `${open} connections stayed open with a cap of 5`);
  } finally { s.stop(); }
});

test("request-abort noise (Error: aborted / ECONNRESET) is throttled to one warning, real errors still log as errors", async () => {
  const s = await start({ NODE_ENV: "production" });
  try {
    const err = [];
    s.child.stderr.on("data", (d) => err.push(...String(d).split("\n").filter((l) => l.startsWith("{"))));
    await get(s.port, "/abort-noise");
    await sleep(200);
    const all = [...s.logs(), ...err].map((l) => JSON.parse(l));
    assert.equal(all.filter((l) => l.name === "request_aborted").length, 1);
    assert.equal(all.filter((l) => l.level === "error" && /aborted/.test(l.msg)).length, 1, "only the outbound-client abort stays an error");
    assert.equal(all.filter((l) => l.msg === "user ann did 3 things").length, 1, "printf-style formatting is kept");
    assert.equal(all.filter((l) => l.level === "error" && l.msg === "Error: a real failure").length, 1);
  } finally { s.stop(); }
});
