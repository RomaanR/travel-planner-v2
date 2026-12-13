// QA round 3: extra coverage for src/preload/server-preload.cjs. Run: node --test scripts/test-qa3.mjs
// (in `npm test`; a `todo` case documents a known gap and may fail without failing the run).
//
// Gaps covered that scripts/test-server-preload.mjs does not exercise:
//   - the 15 s / 30 s receive timeouts are actually applied (a mutation that changed them survived)
//   - each pipelined or keep-alive request is judged separately (totals above the limit are fine)
//   - Expect: 100-continue, Transfer-Encoding + Content-Length together, HEAD, writeHead with explicit headers
//   - a body on a request the app answers without reading is still cut off at the limit
//   - the total of all unfinished bodies is bounded, not just each connection (60 x 1 MB held open)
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
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/rss") return res.end(String(process.memoryUsage().rss));
    if (u.pathname === "/timeouts") return res.end(JSON.stringify({ headers: server.headersTimeout, request: server.requestTimeout }));
    if (u.pathname === "/early") { res.statusCode = 200; return res.end("early"); } // answers without reading the body, like a 401/413 from middleware
    if (u.pathname === "/hold") { globalThis.keep ??= []; req.on("data", (c) => globalThis.keep.push(c)); return; }              // never answers: buffers like Next does
    if (u.pathname.startsWith("/news")) {
      res.setHeader("Cache-Control", "public, s-maxage=3600");
      if (u.searchParams.get("explicit")) return res.writeHead(500, { "Cache-Control": "public, s-maxage=3600" }), res.end("x");
      res.statusCode = Number(u.searchParams.get("status") ?? 200);
      return res.end("news");
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => res.end("got " + Buffer.concat(chunks).length));
  });
  server.listen(0, "127.0.0.1", () => console.error("PORT " + server.address().port));
`;

async function start(env = {}) {
  const child = spawn(process.execPath, ["--require", GUARD, "-e", SERVER], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const port = await new Promise((resolve, reject) => {
    let err = "";
    child.stderr.on("data", (d) => { err += d; const m = /PORT (\d+)/.exec(err); if (m) resolve(Number(m[1])); });
    child.on("exit", () => reject(new Error("server exited: " + err)));
  });
  return { child, port, stop: () => child.kill() };
}

/** Sends raw bytes on one socket and collects what comes back for `ms`. */
function raw(port, write, ms = 1500) {
  return new Promise((resolve) => {
    const s = net.connect(port, "127.0.0.1", () => write(s));
    let buf = "", closed = false;
    s.on("data", (d) => { buf += d; });
    s.on("error", () => {});
    s.on("close", () => { closed = true; });
    setTimeout(() => { const out = { buf, closed }; s.destroy(); resolve(out); }, ms);
  });
}

const getText = (port, path, opts = {}) => new Promise((resolve, reject) => {
  http.request({ host: "127.0.0.1", port, path, agent: false, ...opts }, (res) => {
    let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
  }).on("error", reject).end();
});

let srv;
before(async () => { srv = await start(); });
after(() => srv.stop());

test("slow-request limits are applied: headersTimeout 15 s, requestTimeout 30 s", async () => {
  const { body } = await getText(srv.port, "/timeouts");
  assert.deepEqual(JSON.parse(body), { headers: 15_000, request: 30_000 });
});

test("pipelined requests are judged separately: 200 x 20 KB bodies (4 MB in one write) are all answered", async () => {
  const body = "x".repeat(20 * 1024);
  const one = `POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${body.length}\r\n\r\n${body}`;
  const { buf, closed } = await raw(srv.port, (s) => s.write(one.repeat(200)), 4000);
  assert.equal((buf.match(/HTTP\/1\.1 200/g) ?? []).length, 200);
  assert.equal(closed, false, "connection must stay open");
});

test("keep-alive: sequential 0.9 MB save-sized bodies on one connection (3.6 MB total) are all accepted", async () => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  try {
    for (let i = 0; i < 4; i++) {
      const r = await new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: srv.port, path: "/itinerary", method: "POST", agent }, (res) => {
          let b = ""; res.on("data", (d) => { b += d; }); res.on("end", () => resolve(b));
        });
        req.on("error", reject);
        req.end(Buffer.alloc(900_000, 0x61));
      });
      assert.equal(r, "got 900000");
    }
  } finally { agent.destroy(); }
});

test("Expect: 100-continue: an over-limit declared length is destroyed, an in-limit one proceeds", async () => {
  const over = await raw(srv.port, (s) => s.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: ${300 * MB}\r\nExpect: 100-continue\r\n\r\n`));
  assert.equal(over.closed, true);
  const ok = await raw(srv.port, (s) => {
    s.write(`POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\nExpect: 100-continue\r\n\r\n`);
    s.once("data", () => s.write("hello"));
  });
  assert.match(ok.buf, /100 Continue/);
  assert.match(ok.buf, /got 5/);
});

test("Transfer-Encoding together with Content-Length is rejected by the parser (no request smuggling path)", async () => {
  const r = await raw(srv.port, (s) => s.write("POST / HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\n"));
  assert.match(r.buf, /^HTTP\/1\.1 400/);
  assert.equal(r.closed, true);
});

test("failed /news is never cacheable on HEAD and with a query string", async () => {
  const head = await getText(srv.port, "/news/spain?status=500", { method: "HEAD" });
  assert.equal(head.headers["cache-control"], "private, no-store");
  const q = await getText(srv.port, "/news?status=404&topic=safety");
  assert.equal(q.headers["cache-control"], "private, no-store");
});

test("failed /news is never cacheable even if the app passes Cache-Control to writeHead() itself",
  async () => {
    const r = await getText(srv.port, "/news?explicit=1");
    assert.equal(r.status, 500);
    assert.equal(r.headers["cache-control"], "private, no-store");
  });

test("a body sent to a request the app already answered is still cut off at the limit",
  async () => {
    const s = await start();
    try {
      const sent = await new Promise((resolve) => {
        const sock = net.connect(s.port, "127.0.0.1", () => {
          sock.write("GET /early HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n");
          let n = 0; const piece = Buffer.concat([Buffer.from("10000\r\n"), Buffer.alloc(65536, 0x61), Buffer.from("\r\n")]);
          const iv = setInterval(() => { for (let i = 0; i < 20; i++) { n += 65536; sock.write(piece); } }, 5);
          sock.on("close", () => { clearInterval(iv); resolve(n); });
          sock.on("error", () => {});
          setTimeout(() => { clearInterval(iv); sock.destroy(); resolve(n); }, 3000);
        });
      });
      assert.ok(sent < 40 * MB, `client managed to stream ${(sent / MB).toFixed(0)} MB to an already-answered request`);
    } finally { s.stop(); }
  });

test("many connections each just under the limit do not add up to unbounded memory (60 x 1 MB held open)",
  async () => {
    // A 16 MB total budget (BODY_GUARD_TOTAL_LIMIT) instead of the production default of 64 MB, so the bound below is meaningful.
    const s = await start({ BODY_GUARD_TOTAL_LIMIT: String(16 * MB) });
    try {
      const rss0 = Number((await getText(s.port, "/rss")).body);
      const socks = [];
      for (let i = 0; i < 60; i++) {
        const sock = net.connect(s.port, "127.0.0.1", () => {
          sock.write(`POST /itinerary HTTP/1.1\r\nHost: x\r\nContent-Length: ${1_000_000 + 10}\r\n\r\n`);
          sock.write(Buffer.alloc(1_000_000, 0x61));
        });
        sock.on("error", () => {});
        socks.push(sock);
      }
      await new Promise((r) => setTimeout(r, 2500));
      const rss1 = Number((await getText(s.port, "/rss")).body);
      socks.forEach((x) => x.destroy());
      // Unbounded this would be ~60 MB; a 16 MB budget (8 MB per viewer, and all sockets are one viewer) allows about 8 MB.
      assert.ok(rss1 - rss0 < 35 * MB, `RSS grew by ${((rss1 - rss0) / MB).toFixed(0)} MB for 60 connections`);
    } finally { s.stop(); }
  });

// ── shutdown budget, with time compressed 20x (Linux/macOS only: Windows cannot deliver SIGTERM to a node child) ──
const TIMEWARP = fileURLToPath(new URL("./qa3-timewarp-child.mjs", import.meta.url));
const skipSig = process.platform === "win32" ? "SIGTERM is not deliverable to node children on Windows" : false;

function shutdownRun(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TIMEWARP], { env: { ...process.env, NEXT_MANUAL_SIG_HANDLE: "true", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", sentAt = 0, killedEarly = false;
    const onData = (d) => {
      out += d;
      if (!sentAt && out.includes("READY")) { sentAt = Date.now(); child.kill("SIGTERM"); }
      if (env.KILL_ON_DRAINING && out.includes("shutdown_draining") && !killedEarly) { killedEarly = true; child.kill("SIGKILL"); }
    };
    child.stdout.on("data", onData); child.stderr.on("data", onData);
    const hard = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("exit", (code, signal) => { clearTimeout(hard); resolve({ code, signal, ms: Date.now() - sentAt, out }); });
  });
}
const jsonLines = (out) => out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));

test("shutdown budget: a job that never settles is cut off after grace + drain (109 s real = 5.45 s here), cleanup runs once, exit 0",
  { skip: skipSig }, async () => {
    const r = await shutdownRun({});
    assert.equal(r.code, 0);
    // 10 s grace + (115 - 10 - 5 - 1) = 99 s drain + 1 s flush = 110 s real = 5.5 s at 20x. A drain budget that ignores the grace adds 10 s real (0.5 s here).
    assert.ok(r.ms >= 5300 && r.ms < 5900, `shutdown took ${r.ms} ms (expected about 5500)`);
    const names = jsonLines(r.out).map((l) => l.name ?? l.msg);
    assert.equal(names.filter((n) => n === "qa_cleanup_ran").length, 1, "shutdown cleanup must run exactly once");
    assert.deepEqual(names.filter((n) => n.startsWith("shutdown_")), ["shutdown_draining", "shutdown_complete"]);
    assert.ok(names.indexOf("qa_cleanup_ran") < names.indexOf("shutdown_complete"));
  });

test("SHUTDOWN_GRACE_MS is capped at 60 s", { skip: skipSig }, async () => {
  const r = await shutdownRun({ SHUTDOWN_GRACE_MS: "999999", KILL_ON_DRAINING: "1" });
  assert.equal(jsonLines(r.out).find((l) => l.name === "shutdown_draining")?.graceMs, 60_000);
});

// ── JSON console: log-injection edge cases ───────────────────────────────────────────────────
const JSON_CONSOLE = fileURLToPath(new URL("../src/preload/jsonConsole.cjs", import.meta.url));

function consoleOut(...argLists) {
  const code = `
    const { installJsonConsole } = require(${JSON.stringify(JSON_CONSOLE)});
    installJsonConsole();
    for (const args of ${JSON.stringify(argLists)}) console.log(...args);`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "pipe"] });
    let out = ""; child.stdout.on("data", (d) => { out += d; });
    child.on("exit", () => resolve(out));
  });
}

test("jsonConsole: valid JSON that contains a raw line break (between tokens) is wrapped, never passed through as two lines", async () => {
  const forged = '{"level":"info",\n"ts":"x","msg":"first"}\n{"level":"error","ts":"x","msg":"forged second line"}';
  const out = await consoleOut([forged], ['{"level":"info",\n"ts":"x","msg":"just a break"}'], ['{"level":"info", "ts":"x"}']);
  const lines = out.split("\n").filter(Boolean);
  assert.equal(lines.length, 3, `each console call must produce exactly one line, got ${lines.length}`);
  for (const l of lines) assert.equal(JSON.parse(l).level, "info");
});

test("jsonConsole: only our own events pass through (string level, ts or name, single string argument)", async () => {
  const out = await consoleOut(
    ['{"level":"info","ts":"t","msg":"ours"}'],      // passes through unchanged
    ['{"level":1,"ts":"t"}'],                          // level not a string: wrapped
    ['{"msg":"no level","ts":"t"}'],                   // no level: wrapped
    ['{"level":"info"}'],                              // neither ts nor name: wrapped
    ['{"level":"info","ts":"t"}', "second argument"],  // two arguments: wrapped
  );
  const lines = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(lines.length, 5);
  assert.equal(lines[0].msg, "ours");
  for (const l of lines.slice(1)) assert.ok(typeof l.msg === "string" && l.msg.includes("level") || l.msg.includes("msg"), "wrapped lines carry the original text in msg");
  assert.equal(lines.slice(1).every((l) => l.level === "info" && typeof l.ts === "string"), true);
});
