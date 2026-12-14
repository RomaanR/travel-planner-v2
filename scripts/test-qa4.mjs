// QA round 4: the request-body reservation budget of src/preload/server-preload.cjs.
// node --test scripts/test-qa4.mjs
// Every test fills the budget, ends the requests in some way, and then checks that EXACTLY the same
// number of reservations fit again: a reservation that leaks (or is released twice) shows up as a
// changed count. The child server buffers bodies and never answers /hold, like Next does.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GUARD = fileURLToPath(new URL("../src/preload/server-preload.cjs", import.meta.url));
const MB = 1024 * 1024;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SERVER = `
  const http = require("node:http");
  if (process.env.TIME_SCALE) { const real = Date.now, t0 = real(); Date.now = () => t0 + (real() - t0) * Number(process.env.TIME_SCALE); }
  const server = http.createServer((req, res) => {
    // Only some paths may carry a big body (see PATH_LIMITS in the preload), so the held / early routes live under
    // /itinerary?m=hold and /itinerary?m=early; plain /itinerary echoes the body.
    const u = new URL(req.url, "http://x");
    const route = u.pathname === "/itinerary" && u.searchParams.has("m") ? "/" + u.searchParams.get("m") : u.pathname;
    if (route === "/hold") { globalThis.keep ??= []; req.on("data", (c) => globalThis.keep.push(c)); return; }
    if (route === "/early") return res.end("early");
    if (route === "/intervals") return res.end(String(globalThis.__liveIntervals ?? -1));
    if (route === "/props") return res.end(JSON.stringify({ headers: server.headersTimeout, request: server.requestTimeout, max: server.maxConnections, check: server.connectionsCheckingInterval }));
    if (route === "/count") return res.end(String(globalThis.seen ?? 0));
    if (route === "/hold-count") { globalThis.seen = (globalThis.seen ?? 0) + 1; globalThis.keep ??= []; req.on("data", (c) => globalThis.keep.push(c)); return; } // never answers
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => res.end("got " + Buffer.concat(chunks).length));
  });
  server.listen(0, "127.0.0.1", () => console.error("PORT " + server.address().port));
`;

// Loaded before the guard: counts setInterval timers that are still running (the guard keeps one while bodies are pending).
const SHIM = join(tmpdir(), "qa4-interval-shim.cjs");
writeFileSync(SHIM, `
  const live = new Set(); globalThis.__liveIntervals = 0;
  const si = global.setInterval, ci = global.clearInterval;
  global.setInterval = function (...a) { const t = si.apply(this, a); live.add(t); globalThis.__liveIntervals = live.size; return t; };
  global.clearInterval = function (t) { live.delete(t); globalThis.__liveIntervals = live.size; return ci.call(this, t); };
`);

async function start(env = {}) {
  const child = spawn(process.execPath, ["--require", SHIM, "--require", GUARD, "-e", SERVER], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.resume();
  const port = await new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (d) => { err += d; const m = /PORT (\d+)/.exec(err); if (m) resolve(Number(m[1])); });
    child.on("exit", () => reject(new Error("server exited: " + err)));
  });
  return { port, stop: () => child.kill() };
}

/** Opens one connection, sends `head` (+ `body`), and tracks whether the server closed it. */
function open(port, head, body = "") {
  const sock = net.connect(port, "127.0.0.1", () => { sock.write(head + body); });
  sock.dead = false;
  sock.on("close", () => { sock.dead = true; });
  sock.on("error", () => {});
  sock.on("data", () => {});
  return sock;
}

const chunkedHead = (path = "/itinerary?m=hold", method = "POST") => `${method} ${path} HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n`;
const declaredHead = (declared, path = "/itinerary?m=hold", method = "POST", extra = "") => `${method} ${path} HTTP/1.1\r\nHost: x\r\nContent-Length: ${declared}\r\n${extra}\r\n`;

/** Opens `n` connections one after another; returns how many the guard kept (the others were destroyed at admission). */
async function admit(n, mk) {
  const socks = [];
  for (let i = 0; i < n; i++) {
    const s = mk();
    await sleep(120);
    socks.push(s);
  }
  return { admitted: socks.filter((s) => !s.dead).length, socks };
}
const closeAll = (socks) => socks.forEach((s) => s.destroy());

test("the budget is exactly full again after every way a request can end (5 cycles each)", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(4 * MB) }); // four 1 MiB chunked reservations
  const endings = {
    destroy: (sock) => sock.destroy(),
    "TCP RST": (sock) => sock.resetAndDestroy(),
    "half-close (FIN) mid-body": (sock) => sock.end(),
    "body completed, request left unanswered": (sock) => sock.write("\r\n0\r\n\r\n"),
  };
  try {
    for (const [name, end] of Object.entries(endings)) {
      for (let cycle = 1; cycle <= 5; cycle++) {
        const { admitted, socks } = await admit(5, () => open(s.port, chunkedHead(), name.startsWith("body completed") ? "a\r\naaaaaaaaaa" : "400\r\naaaaaaaaaa"));
        assert.equal(admitted, 4, `${name}, cycle ${cycle}: expected exactly 4 reservations to fit, got ${admitted}`);
        socks.forEach((x) => { if (!x.dead) end(x); });
        await sleep(250);
        closeAll(socks);
      }
    }
  } finally { s.stop(); }
});

test("a request the app answers at once gives its reservation back (release on response close)", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(4 * MB) });
  try {
    // 12 x 0.9 MB declared = 10.8 MB against a 4 MB budget; /early answers before reading anything.
    const { admitted, socks } = await admit(12, () => open(s.port, declaredHead(Math.floor(0.9 * MB), "/itinerary?m=early"), "x"));
    assert.equal(admitted, 12, "answered requests kept their reservation");
    closeAll(socks);
  } finally { s.stop(); }
});

test("the free pass is exactly 32 KB: 32768 reserves nothing, 32769 reserves its declared size", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(MB) });
  try {
    const free = await admit(50, () => open(s.port, declaredHead(32768), "a".repeat(100)));
    assert.equal(free.admitted, 50, "32 KB bodies must never be refused");
    closeAll(free.socks);
    await sleep(250);
    const paid = await admit(40, () => open(s.port, declaredHead(32769), "a".repeat(100)));
    assert.equal(paid.admitted, Math.floor(MB / 32769), "a body just over 32 KB must reserve its declared size");
    closeAll(paid.socks);
  } finally { s.stop(); }
});

test("GET and HEAD with a body, and Expect: 100-continue, are budgeted like a POST", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(4 * MB) });
  try {
    const size = Math.floor(0.9 * MB);
    for (const [name, mk] of [
      ["GET + Content-Length", () => open(s.port, declaredHead(size, "/itinerary?m=hold", "GET"), "x")],
      ["HEAD + Content-Length", () => open(s.port, declaredHead(size, "/itinerary?m=hold", "HEAD"), "x")],
      ["GET + chunked", () => open(s.port, chunkedHead("/itinerary?m=hold", "GET"), "400\r\nx")],
      ["POST + Expect: 100-continue", () => open(s.port, declaredHead(size, "/itinerary?m=hold", "POST", "Expect: 100-continue\r\n"))],
    ]) {
      const { admitted, socks } = await admit(6, mk);
      assert.ok(admitted >= 3 && admitted <= 4, `${name}: ${admitted} of 6 fit in a 4 MB budget`);
      closeAll(socks);
      await sleep(250);
    }
  } finally { s.stop(); }
});

test("pipelined requests are each judged on their own: 40 x 30 KB in one write all get answered", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(MB) });
  try {
    const body = "x".repeat(30 * 1024);
    const one = `POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const got = await new Promise((resolve) => {
      const sock = net.connect(s.port, "127.0.0.1", () => sock.write(one.repeat(40)));
      let buf = "";
      sock.on("data", (d) => { buf += d; if ((buf.match(/HTTP\/1\.1 200/g) ?? []).length === 40) { sock.destroy(); resolve(40); } });
      sock.on("error", () => {});
      setTimeout(() => { sock.destroy(); resolve((buf.match(/HTTP\/1\.1 200/g) ?? []).length); }, 8000);
    });
    assert.equal(got, 40);
  } finally { s.stop(); }
});

test("3000 keep-alive POSTs that each need a reservation leave the budget empty", async () => {
  const size = 40_000; // over the free pass, so each request reserves 40000 bytes
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(MB) });
  try {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 10 });
    const body = Buffer.alloc(size, 0x61);
    const once = () => new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: s.port, method: "POST", path: "/itinerary", agent, headers: { "content-length": size } }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); });
      req.on("error", reject);
      req.end(body);
    });
    for (let i = 0; i < 300; i++) assert.deepEqual(await Promise.all(Array.from({ length: 10 }, once)), Array(10).fill(200));
    agent.destroy();
    await sleep(200);
    const { admitted, socks } = await admit(30, () => open(s.port, declaredHead(size), "a"));
    assert.equal(admitted, Math.floor(MB / size), "reservations leaked or were released twice");
    closeAll(socks);
  } finally { s.stop(); }
});

test("a stalled or dripping body gives its reservation back when it is cut off (clock sped up 10x)", async () => {
  const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(4 * MB), TIME_SCALE: "10" });
  try {
    const stalled = await admit(5, () => open(s.port, chunkedHead(), "400\r\naaaa"));
    assert.equal(stalled.admitted, 4);
    await sleep(1500); // 10 s idle = 1 s real
    assert.equal(stalled.socks.filter((x) => !x.dead).length, 0, "idle bodies are still open");
    const drip = [];
    for (let i = 0; i < 4; i++) {
      const sock = open(s.port, chunkedHead(), "400\r\na");
      const iv = setInterval(() => sock.write("a"), 100);
      sock.on("close", () => clearInterval(iv));
      drip.push(sock);
      await sleep(120);
    }
    assert.equal(drip.filter((x) => !x.dead).length, 4, "drippers are admitted");
    await sleep(3600); // 30 s total = 3 s real (the drippers started up to 0.5 s apart)
    assert.equal(drip.filter((x) => !x.dead).length, 0, "dripping bodies are still open after the 30 s total");
    const again = await admit(5, () => open(s.port, chunkedHead(), "400\r\naaaa"));
    assert.equal(again.admitted, 4, "the budget did not come back after the cut-offs");
    closeAll(again.socks);
  } finally { s.stop(); }
});

test("the 10 ms accounting timer runs only while a body is pending", async () => {
  const s = await start();
  try {
    const intervals = () => new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: s.port, path: "/intervals", agent: false }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve(Number(b))); }).on("error", reject));
    assert.equal(await intervals(), 0, "no timer before any body");
    const held = open(s.port, declaredHead(40_000), "a");
    await sleep(200);
    assert.equal(await intervals(), 1, "one timer while a body is pending");
    held.destroy();
    for (let i = 0; i < 5; i++) await new Promise((resolve) => { const r = http.request({ host: "127.0.0.1", port: s.port, method: "POST", path: "/itinerary", agent: false, headers: { "content-length": 40_000 } }, (res) => { res.resume(); res.on("end", resolve); }); r.end(Buffer.alloc(40_000, 97)); });
    await sleep(1500);
    assert.equal(await intervals(), 0, "the timer must stop once every body has ended or its connection is gone");
  } finally { s.stop(); }
});

test("the server limits are installed: headers 15 s, whole request 30 s, 5000 connections (MAX_CONNECTIONS overrides)", async () => {
  const props = async (env) => {
    const s = await start(env);
    try { return await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: s.port, path: "/props", agent: false }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve(JSON.parse(b))); }).on("error", reject)); } finally { s.stop(); }
  };
  assert.deepEqual(await props({}), { headers: 15_000, request: 30_000, max: 5000, check: 5000 });
  assert.equal((await props({ MAX_CONNECTIONS: "7" })).max, 7);
  assert.equal((await props({ MAX_CONNECTIONS: "0" })).max, 5000, "an invalid value falls back to the default");
});

test("MAX_CONNECTIONS slots come back when connections close, and the server answers once they do", async () => {
  const s = await start({ MAX_CONNECTIONS: "5" });
  try {
    const fill = async () => {
      const socks = Array.from({ length: 5 }, () => { const x = net.connect(s.port, "127.0.0.1"); x.dead = false; x.on("close", () => { x.dead = true; }); x.on("error", () => {}); return x; });
      await sleep(300);
      return socks;
    };
    for (let round = 0; round < 3; round++) {
      const socks = await fill();
      assert.equal(socks.filter((x) => !x.dead).length, 5, `round ${round}: slots were not freed`);
      const sixth = net.connect(s.port, "127.0.0.1"); sixth.on("error", () => {});
      let sixthDead = false; sixth.on("close", () => { sixthDead = true; });
      await sleep(300);
      assert.equal(sixthDead, true, "a connection over the cap was accepted");
      closeAll(socks);
      await sleep(300);
    }
    const r = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: s.port, path: "/", agent: false }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject));
    assert.equal(r, 200);
  } finally { s.stop(); }
});

// QA round 4: bodies up to 32 KB reserve nothing, and a client can PIPELINE them: the HTTP parser hands every pipelined
// request to the app at once while the first is still unanswered, so 100 connections x thousands of 32 KB bodies filled
// the V8 heap (RSS 1.3-1.9 GB, one run crashed Next). The preload now destroys a connection with more than 8 unanswered requests.
test("pipelining cannot sidestep the budget: at most a handful of unanswered requests per connection reach the app", async () => {
  const s = await start();
  try {
    const body = "x".repeat(30 * 1024);
    const one = `POST /hold-count HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
    const sock = net.connect(s.port, "127.0.0.1", () => sock.write(one.repeat(2000)));
    sock.on("error", () => {});
    sock.on("data", () => {});
    await sleep(2500);
    const seen = await new Promise((resolve, reject) => http.get({ host: "127.0.0.1", port: s.port, path: "/count", agent: false }, (res) => { let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve(Number(b))); }).on("error", reject));
    sock.destroy();
    assert.ok(seen <= 16, `the app was handed ${seen} unanswered pipelined requests (60 MB of bodies) on one connection`);
  } finally { s.stop(); }
});

// ── shutdown: the cleanup that refunds a cut-off generation must finish before the process exits (Linux/macOS only) ──
const CLEANUP_CHILD = fileURLToPath(new URL("./qa4-cleanup-child.mjs", import.meta.url));
const skipSig = process.platform === "win32" ? "SIGTERM is not deliverable to node children on Windows" : false;

test("shutdown waits for a slow cleanup (refund) to finish before it logs shutdown_complete and exits", { skip: skipSig }, async () => {
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [CLEANUP_CHILD], { env: { ...process.env, NEXT_MANUAL_SIG_HANDLE: "true" }, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "", sent = false;
    const onData = (d) => { buf += d; if (!sent && buf.includes("READY")) { sent = true; child.kill("SIGTERM"); } };
    child.stdout.on("data", onData); child.stderr.on("data", onData);
    const hard = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("exit", (code) => { clearTimeout(hard); resolve({ code, buf }); });
  });
  const names = out.buf.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l)).map((l) => l.name ?? l.msg);
  assert.equal(out.code, 0);
  assert.ok(names.includes("qa_cleanup_finished"), "the process exited before its cleanup finished: " + JSON.stringify(names));
  assert.ok(names.indexOf("qa_cleanup_finished") < names.indexOf("shutdown_complete"), "shutdown_complete was logged before the cleanup finished");
});
