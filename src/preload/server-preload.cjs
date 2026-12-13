"use strict";
// Preloaded into the web server (`node --require ./preload/server-preload.cjs server.js`).
//
// 1. Request-body guard. Next buffers the whole body of any request that reaches middleware or an
//    unmatched route in memory before it can answer, so one unauthenticated 1 GB POST is enough to
//    OOM-kill the container. Next, Clerk and our routes cannot stop that, because it happens below
//    them. Limits, enforced when the request headers arrive (admission) and while the body streams:
//      - per path: only the paths that need a big body may have one. Every other path is capped at
//        BODY_GUARD_LIMIT (default 64 KB); a declared Content-Length over the cap is rejected before
//        any body byte is read, and a streamed or chunked body is cut off at the cap. See PATH_LIMITS:
//        the save server action (POST /itinerary, a signed token of up to 900,000 characters, see
//        src/lib/saveToken.ts) gets 1 MiB, the Stripe and Clerk webhooks 512 KB (the Stripe webhook is the
//        one that can be large), and the small public routes keep their own caps (events 2 KB, support 16 KB;
//        the itinerary stream's own cap is 32 KB, under the 64 KB default).
//      - reservations: a body on one of the large paths that declares more than 32 KB (or is chunked,
//        whose size is unknown and so reserves the path's cap) must RESERVE that size out of
//        BODY_GUARD_TOTAL_LIMIT (default 64 MB, memory use about 2.5 times that); a request that does not
//        fit is destroyed before its body is read. Everything else reserves nothing, so ordinary POSTs
//        keep working during an attack (bounded by MAX_CONNECTIONS x 64 KB).
//        Reserving is necessary because measuring is too late: the event loop reads up to about 2 MB per
//        socket per iteration, so 500 sockets deliver 1 GB before any timer (a poll) can run. Measured
//        in a 2 GB container, 500 connections of 1.99 MB took RSS from 81 MB to 1.35 GB with a poll-only guard.
//      - per viewer: one viewer (client IP) may hold at most BODY_GUARD_VIEWER_LIMIT (default 8 MB) of
//        reservations, so a few connections cannot pin the whole budget and starve everyone else's save.
//        The viewer is the IP in the CloudFront-Viewer-Address header, which is TRUSTED here: CloudFront
//        overwrites whatever a client sends, and the ALB accepts only CloudFront (docs/aws-infra-requirements.md).
//        Only without that header (local runs) does it fall back to the socket's remote address.
//      - in time: a body that has stalled for 10 s, or is still unfinished after 30 s, is destroyed, so a
//        held-open half-sent body cannot sit in memory.
//      - pipelining: a connection may have at most 8 unanswered requests (browsers and the ALB never pipeline);
//        otherwise bodies of 32 KB or less, which reserve nothing, could be stacked by the thousand on one socket.
//    Plus a cap on simultaneous connections (MAX_CONNECTIONS, default 5000). Residual: a client can still
//    hold connections open up to that cap and lock out new ones until they time out (headers 15 s, checked every
//    5 s); CloudFront and WAF connection and rate limits are the outer layer, the ALB limits origin connections.
//    Upgrade (WebSocket) requests are refused outright: nothing in this app uses them.
//
//    Bytes are counted by polling socket.bytesRead every 10 ms (Node's HTTP parser reads the socket
//    natively, so a 'data' listener on the socket never fires) for the per-request, stall and time
//    rules. Notes: pipelined requests on one connection share bytesRead, so each request is measured from
//    the count at its own start; a request whose response is already finished but whose body is still
//    arriving (Node discards it) gives its reservation back, because discarded bytes are not buffered;
//    a handler that never reads a CHUNKED body and keeps answering for more than 30 s has its connection
//    destroyed by the time rule (a Content-Length body that has fully arrived is released at once).
//
//    AWS WAF cannot do this job: on CloudFront it inspects only the first 16 KB of a body (raisable to
//    64 KB), and a size constraint on the Content-Length HEADER measures the length of the header
//    text, not its numeric value. Chunked bodies have no Content-Length at all, so this guard is
//    their only control; WAF and CloudFront rate rules are the outer layer.
//
// 2. Slow-request limits: a request's headers must arrive within 15 s and the whole request within
//    30 s (Node's defaults are 60 s and 300 s). These apply to RECEIVING a request only: a response may
//    stream for minutes and an idle keep-alive connection lives for KEEP_ALIVE_TIMEOUT (335 s); both
//    were verified with scripts/verify-server-timeouts.mjs (a 290 s response, a 200 s idle reuse).
//    Node checks connections every 30 s, so a stalled client is dropped within 45 s / 60 s; the body
//    timers above are tighter.
//
// 3. No shared caching of failed /news pages. next.config.mjs marks /news pages publicly cacheable
//    for an hour, and Next applies that header to every response for the path, including the 500 it
//    sends when the database is down and the 404 for an unknown country. Cached at CloudFront, an
//    outage would outlive itself by an hour. Next 14 gives a page no way to change its own headers, so
//    any /news response with status 400 or above is rewritten to `private, no-store` here (also when
//    the app passes its own Cache-Control to writeHead()).
//
// 4. JSON console, installed before Next prints its startup banner so that every line the
//    container writes is JSON (the same patch src/instrumentation.ts applies; installing twice is a no-op).
//    Lines for requests that clients abort ("Error: aborted", ECONNRESET), which include every
//    connection this guard destroys, are throttled there to one warning per 10 s.

const http = require("node:http");
const { isIP } = require("node:net");
const { installJsonConsole } = require("./jsonConsole.cjs");

if (process.env.NODE_ENV === "production") installJsonConsole();

const HEADERS_TIMEOUT_MS = 15_000;
const REQUEST_TIMEOUT_MS = 30_000;
const BODY_IDLE_MS = 10_000;
const BODY_MAX_MS = 30_000;
const POLL_MS = 10;
const LOG_EVERY_MS = 1000;

const positive = (name, fallback) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};
const KB = 1024;
const DEFAULT_PATH_LIMIT = positive("BODY_GUARD_LIMIT", 64 * KB);
const TOTAL_LIMIT = positive("BODY_GUARD_TOTAL_LIMIT", 64 * 1024 * KB);
const VIEWER_LIMIT = positive("BODY_GUARD_VIEWER_LIMIT", 8 * 1024 * KB);
// Paths that may carry a body bigger than the default, and how big. A new route that takes a large body
// must be added here, or it is capped at BODY_GUARD_LIMIT.
const PATH_LIMITS = new Map([
  ["/api/events", 2 * KB], // the routes enforce the same caps themselves; this stops the bytes earlier
  ["/api/support", 16 * KB],
  ["/itinerary", 1024 * KB], // saveTripToDb server action: token up to 900,000 chars (saveToken.ts) plus form framing
  ["/api/stripe/webhook", 512 * KB],
  ["/api/webhooks/clerk", 512 * KB],
]);
const FREE_BODY = 32 * KB; // on a large path, a body this small reserves nothing
const MAX_CONNECTIONS = positive("MAX_CONNECTIONS", 5000);
const MAX_UNANSWERED = 8; // pipelined requests per connection that the app may hold at once
const CONNECTIONS_CHECK_MS = 5000;

let lastLogAt = 0;
let suppressed = 0;

// One warning per destroyed connection, but at most one line a second: an attacker must not be
// able to fill the log (and the CloudWatch bill) by opening connections.
function warn(why, req, limit) {
  const now = Date.now();
  if (now - lastLogAt < LOG_EVERY_MS) {
    suppressed++;
    return;
  }
  const entry = {
    level: "warn",
    msg: "request refused by the body guard, connection destroyed",
    name: "body_guard_rejected",
    why,
    path: String(req.url ?? "").split("?")[0].slice(0, 100),
    limit,
    ...(why === "total" ? { totalLimit: TOTAL_LIMIT } : {}),
    ...(why === "viewer" ? { viewerLimit: VIEWER_LIMIT } : {}),
    ...(suppressed ? { suppressed } : {}),
    ts: new Date().toISOString(),
  };
  lastLogAt = now;
  suppressed = 0;
  console.log(JSON.stringify(entry));
}

// ─── /news: failed responses are never shared-cacheable ──────────────────────────
function withoutCacheControl(arg) {
  if (Array.isArray(arg)) {
    if (arg.every((x) => Array.isArray(x))) return arg.filter(([k]) => String(k).toLowerCase() !== "cache-control");
    const out = []; // flat [name, value, name, value, ...]
    for (let i = 0; i < arg.length; i += 2) if (String(arg[i]).toLowerCase() !== "cache-control") out.push(arg[i], arg[i + 1]);
    return out;
  }
  if (arg && typeof arg === "object") {
    return Object.fromEntries(Object.entries(arg).filter(([k]) => k.toLowerCase() !== "cache-control"));
  }
  return arg;
}

function neverCacheFailedNews(req, res) {
  // next.config.mjs header rules match paths case-insensitively, so /NEWS gets the public header too.
  const path = String(req.url ?? "").split("?")[0].toLowerCase();
  if (path !== "/news" && !path.startsWith("/news/")) return;
  const writeHead = res.writeHead;
  res.writeHead = function (status, ...rest) {
    // Anything but a success (or a 304) must not be shared, and neither may a response that sets a cookie.
    const failed = status >= 300 && status !== 304;
    if (failed || this.getHeader("set-cookie") !== undefined || rest.some(hasSetCookie)) {
      this.setHeader("Cache-Control", "private, no-store");
      rest = rest.map(withoutCacheControl); // a header passed here would override the line above
    }
    return writeHead.call(this, status, ...rest);
  };
}

function hasSetCookie(arg) {
  if (Array.isArray(arg)) return arg.some((x) => (Array.isArray(x) ? x[0] : x) && String(Array.isArray(x) ? x[0] : x).toLowerCase() === "set-cookie");
  return !!arg && typeof arg === "object" && Object.keys(arg).some((k) => k.toLowerCase() === "set-cookie");
}

// ─── Request-body accounting ─────────────────────────────────────────────────────
const active = new Set(); // one entry per request whose body is not complete yet
let reserved = 0; // bytes reserved by the entries in `active`
const reservedByViewer = new Map();
let timer = null;

// The viewer is the address in CloudFront-Viewer-Address, parsed like parseViewerAddress() in
// src/lib/ratelimit.ts ("203.0.113.9:44321", "[2001:db8::1]:44321", a bare address, or an unbracketed IPv6 with
// a trailing port) and reduced like its normalizeIp(): an IPv6 client controls a whole /64, so it is keyed on
// the /64 prefix. Anything that is not a valid address falls back to the socket's address.
function parseViewerAddress(value) {
  if (isIP(value)) return value;
  const bracketed = value.match(/^\[([^\]]+)\](?::\d{1,5})?$/);
  const ip = bracketed ? bracketed[1] : value.replace(/:\d{1,5}$/, "");
  return isIP(ip) ? ip : null;
}

function normalizeIp(ip) {
  if (!ip.includes(":")) return ip;
  let addr = ip.split("%")[0].toLowerCase();
  const mapped = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/); // IPv4-mapped is really an IPv4 client
  if (mapped) return mapped[1];
  const v4 = addr.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/); // embedded IPv4 counts as two groups
  if (v4) {
    const hex = (a, b) => (((+a) << 8) | +b).toString(16);
    addr = addr.slice(0, addr.length - v4[0].length) + `${hex(v4[1], v4[2])}:${hex(v4[3], v4[4])}`;
  }
  const [head, tail] = addr.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail !== undefined && tail ? tail.split(":") : [];
  const missing = Math.max(0, 8 - headGroups.length - tailGroups.length);
  const groups = tail === undefined ? headGroups : [...headGroups, ...Array(missing).fill("0"), ...tailGroups];
  if (groups.length < 4) return ip;
  return groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":") + "::/64";
}

function viewerOf(req) {
  const header = String(req.headers["cloudfront-viewer-address"] ?? "").split(",")[0].trim();
  const ip = header ? parseViewerAddress(header) : null;
  return ip ? normalizeIp(ip) : req.socket.remoteAddress ?? "unknown";
}

function release(entry) {
  reserved -= entry.reserved;
  if (entry.reserved) {
    const left = (reservedByViewer.get(entry.viewer) ?? 0) - entry.reserved;
    if (left > 0) reservedByViewer.set(entry.viewer, left);
    else reservedByViewer.delete(entry.viewer);
  }
  entry.reserved = 0;
}

function forget(entry) {
  if (!active.delete(entry)) return;
  release(entry);
  if (active.size === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}

function reject(entry, why) {
  forget(entry);
  warn(why, entry.req, entry.limit);
  entry.socket.destroy();
}

function tick() {
  const now = Date.now();
  for (const entry of active) {
    if (entry.socket.destroyed) {
      forget(entry);
      continue;
    }
    const got = entry.socket.bytesRead - entry.base;
    if (got !== entry.received) {
      entry.received = got;
      entry.lastByteAt = now;
    }
    if (got > entry.limit) reject(entry, "streamed");
    else if (entry.declared !== undefined && got >= entry.declared) forget(entry); // all of it has arrived
    else if (now - entry.lastByteAt > BODY_IDLE_MS) reject(entry, "idle");
    else if (now - entry.startedAt > BODY_MAX_MS) reject(entry, "slow");
  }
}

const UNANSWERED = Symbol("travalbee.unanswered");

function guard(req, res) {
  neverCacheFailedNews(req, res);

  // Browsers and the ALB never pipeline, but the HTTP parser hands every pipelined request to the app at once,
  // so thousands of small bodies on one connection would all be buffered while the first is still unanswered.
  // The counter goes up once per request and down once, when that request's response closes (finished or
  // connection gone), so it cannot go negative or leak; normal keep-alive reuse never exceeds 1.
  const socket = req.socket;
  socket[UNANSWERED] = (socket[UNANSWERED] ?? 0) + 1;
  res.once("close", () => { socket[UNANSWERED]--; });
  if (socket[UNANSWERED] > MAX_UNANSWERED) {
    warn("pipelined", req);
    socket.destroy();
    return;
  }

  const length = req.headers["content-length"];
  const hasBody = req.headers["transfer-encoding"] !== undefined || Number(length ?? 0) > 0;
  if (!hasBody) return;

  const path = String(req.url ?? "").split("?")[0].replace(/(?<=.)\/+$/, "");
  const limit = PATH_LIMITS.get(path) ?? DEFAULT_PATH_LIMIT;
  const declared = length !== undefined && req.headers["transfer-encoding"] === undefined ? Number(length) : undefined;
  const entry = {
    req, socket, limit, declared, viewer: viewerOf(req),
    base: socket.bytesRead, received: 0, startedAt: Date.now(), lastByteAt: Date.now(), reserved: 0,
  };

  if (declared !== undefined && declared > limit) return reject(entry, "content-length");
  // Only the large paths reserve anything (see the header comment); everything else is capped at 64 KB.
  const need = limit <= DEFAULT_PATH_LIMIT ? 0 : declared === undefined ? limit : declared > FREE_BODY ? declared : 0;
  if (need) {
    if ((reservedByViewer.get(entry.viewer) ?? 0) + need > VIEWER_LIMIT) return reject(entry, "viewer");
    if (reserved + need > TOTAL_LIMIT) return reject(entry, "total");
    entry.reserved = need;
    reserved += need;
    reservedByViewer.set(entry.viewer, (reservedByViewer.get(entry.viewer) ?? 0) + need);
  }

  active.add(entry);
  timer ??= setInterval(tick, POLL_MS).unref();
  req.once("end", () => forget(entry)); // body fully received: nothing more to count
  // Answered while the body is still arriving: Node discards the rest, so it is no longer buffered.
  res.once("close", () => { if (active.has(entry)) release(entry); });
}

const createServer = http.createServer;
http.createServer = function (...args) {
  const server = createServer.apply(this, args);
  server.prependListener("request", guard);
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;
  // Node looks for stalled connections only every 30 s by default; a flood of connections that never finish
  // their headers would otherwise lock out every probe, the container's own health check included, for that long.
  server.connectionsCheckingInterval = CONNECTIONS_CHECK_MS;
  // Without an "upgrade" listener Node serves an Upgrade request as an ordinary one, and Next answers it with a
  // 500 and an unthrottled error line. Nothing here speaks WebSocket, so refuse it before Next sees it.
  server.prependListener("upgrade", (req, socket) => {
    warn("upgrade", req);
    socket.destroy();
  });
  return server;
};

module.exports = { DEFAULT_PATH_LIMIT, TOTAL_LIMIT, VIEWER_LIMIT, MAX_CONNECTIONS };
