// Slow manual check (about 5 minutes) of the request timeouts set by src/preload/server-preload.cjs.
// Run on the Node version the image uses:
//   docker run --rm -v "$PWD:/w:ro" -w /w node:22-bookworm-slim node scripts/verify-server-timeouts.mjs
// Proves that the short receive limits do not break what the app needs from the server:
//   1. a 290 s response (a ping every 15 s, like the itinerary stream) is delivered in full;
//   2. a keep-alive connection that idles 200 s is reused for the next request;
//   3. a client that dribbles its headers is dropped, and so is one that dribbles its body.
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";

createRequire(import.meta.url)("../src/preload/server-preload.cjs");
const STREAM_MS = 290_000;
const IDLE_MS = 200_000;

const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    if (req.url !== "/stream") return res.end("ok");
    res.writeHead(200, { "content-type": "application/x-ndjson" });
    const t0 = Date.now();
    const timer = setInterval(() => {
      if (Date.now() - t0 >= STREAM_MS) { clearInterval(timer); res.end('{"type":"done"}\n'); }
      else res.write('{"type":"ping"}\n');
    }, 15_000);
  });
});
server.keepAliveTimeout = 335_000;
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const port = server.address().port;
const results = [];
const check = (name, ok, detail) => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`); };

async function longStream() {
  const t0 = Date.now();
  const lines = await new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path: "/stream", agent: false }, (res) => {
      let text = "";
      res.on("data", (d) => { text += d; });
      res.on("end", () => resolve(text.trim().split("\n")));
      res.on("error", reject);
    }).on("error", reject);
  });
  check("290 s response with 15 s pings", lines.at(-1) === '{"type":"done"}', `${lines.length} lines in ${Math.round((Date.now() - t0) / 1000)} s`);
}

async function idleReuse() {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  const once = () => new Promise((resolve, reject) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/", agent }, (res) => { res.resume(); res.on("end", () => resolve(req.reusedSocket)); });
    req.on("error", reject);
  });
  await once();
  await new Promise((r) => setTimeout(r, IDLE_MS));
  const reused = await once().catch((e) => `error ${e.code}`);
  agent.destroy();
  check(`keep-alive connection reused after ${IDLE_MS / 1000} s idle`, reused === true, `reusedSocket=${reused}`);
}

function dribble(name, first, rest, maxMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = net.connect(port, "127.0.0.1", () => {
      s.write(first);
      const timer = setInterval(() => s.write(rest), 5000);
      s.on("close", () => { clearInterval(timer); });
    });
    s.on("error", () => {});
    s.on("close", () => {
      const secs = Math.round((Date.now() - t0) / 1000);
      check(name, Date.now() - t0 <= maxMs, `connection closed after ${secs} s (limit ${maxMs / 1000} s)`);
      resolve();
    });
    setTimeout(() => s.destroy(), maxMs + 5000);
  });
}

await Promise.all([
  longStream(),
  idleReuse(),
  dribble("slow headers are dropped", "GET / HTTP/1.1\r\nHost: x\r\n", "X-A: 1\r\n", 50_000),
  dribble("slow body is dropped", "POST / HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\n", "a", 80_000),
]);
server.close();
process.exit(results.every(Boolean) ? 0 : 1);
