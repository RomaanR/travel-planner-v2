"use strict";
// One-line JSON console, shared by the preload (src/preload/server-preload.cjs, which installs it before
// Next prints its startup banner) and by src/lib/log.ts. Plain CommonJS so that `node --require` can
// load it without a build step. The Symbol.for guard makes installing it twice harmless, even from
// separate bundles.
//
// Next and our own routes call console.* directly, and Next prints unhandled route/page errors with
// multi-line stack traces. Left alone, CloudWatch splits those into one log event per line and a
// `level = "error"` metric filter never sees them. Once installed, every console call becomes a
// single JSON line; lines that are already structured events (from log.ts write()) pass through.

const { format, inspect } = require("node:util");

const PATCHED = Symbol.for("travalbee.console.patched");

// Prisma messages start with a newline, so take the first non-empty line.
const firstLine = (s) => s.split("\n").find((l) => l.trim() !== "") ?? "";

/**
 * Name, message and stack of an error, safe to log. Prisma errors embed the offending query
 * arguments in their message, so those keep only the name, the code and the first message line.
 * @param {unknown} err
 * @returns {{ name: string, code?: string, msg: string, stack?: string }}
 */
function describeError(err) {
  if (!(err instanceof Error)) return { name: "NonError", msg: typeof err === "string" ? firstLine(err) : "Non-error value thrown" };
  const code = err.code;
  const isPrisma = err.name.startsWith("PrismaClient") || (err.constructor?.name ?? "").startsWith("PrismaClient");
  const msg = isPrisma ? firstLine(err.message) : err.message;
  // For Prisma the stack header repeats the full message, so rebuild it from the frames only.
  const frames = (err.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l));
  return {
    name: err.name,
    ...(typeof code === "string" ? { code } : {}),
    msg,
    stack: isPrisma ? [`${err.name}: ${msg}`, ...frames].join("\n") : err.stack,
  };
}

/**
 * True only for a single string argument that is one line of JSON shaped like one of our events: no raw
 * line break, an object with a string `level` and a string `ts` or `name`. Anything else is wrapped, so
 * text can never split one log event into several. Known limit: a lone string that itself parses as such
 * an object also passes through (console.log(userInput) with nothing else would let that input write one
 * forged event), so never log user text as the only argument; log.ts is the way to log structured events.
 * @param {unknown[]} args
 */
function isStructured(args) {
  const [only] = args;
  if (args.length !== 1 || typeof only !== "string" || !only.startsWith('{"') || !only.endsWith("}") || /[\r\n\p{Zl}\p{Zp}]/u.test(only)) return false;
  try {
    const o = JSON.parse(only);
    return typeof o?.level === "string" && (typeof o.ts === "string" || typeof o.name === "string");
  } catch {
    return false;
  }
}

/** @param {"info"|"warn"|"error"} level @param {unknown[]} args */
function toJsonLine(level, args) {
  if (typeof args[0] === "string" && args[0].includes("%")) return formattedLine(level, args);
  const parts = [];
  let stack;
  let code;
  for (const arg of args) {
    if (arg instanceof Error) {
      const d = describeError(arg);
      parts.push(`${d.name}: ${d.msg}`);
      stack ??= d.stack;
      code ??= d.code;
    } else {
      parts.push(typeof arg === "string" ? arg : inspect(arg, { breakLength: Infinity, depth: 3 }));
    }
  }
  return JSON.stringify({ level, msg: parts.join(" "), ...(code ? { code } : {}), ...(stack ? { stack } : {}), ts: new Date().toISOString() });
}

// console.log("user %s did %d things", name, n): keep the printf-style formatting that Node's console has.
// Errors are described by name and message here (their stack goes in the `stack` field, as for any error).
function formattedLine(level, args) {
  const err = args.find((a) => a instanceof Error);
  const d = err ? describeError(err) : undefined;
  const msg = format(...args.map((a) => (a instanceof Error ? `${a.name}: ${describeError(a).msg}` : a)));
  return JSON.stringify({ level, msg, ...(d?.code ? { code: d.code } : {}), ...(d?.stack ? { stack: d.stack } : {}), ts: new Date().toISOString() });
}

// A client that disconnects mid-request makes Node reject the request body with
// `Error: aborted` (code ECONNRESET), and Next logs each one with a stack trace as an error. That
// is not a server fault, and anyone can produce thousands of them (the body-size guard in
// server-preload.cjs destroys connections on purpose), which would fill the log and trip the
// error alarm. They become at most one warning per ABORT_LOG_EVERY_MS, with the number skipped.
// Only errors raised on the SERVER side of a connection qualify (a frame in node:_http_server): the same
// message and code come out of outbound clients (the AWS SDK, Stripe), and those must stay visible errors.
const ABORT_LOG_EVERY_MS = 10_000;
let lastAbortLogAt = 0;
let abortsSkipped = 0;

/** @param {unknown[]} args */
function isClientAbort(args) {
  return args.some(
    (a) => a instanceof Error && a.code === "ECONNRESET" && a.message === "aborted" && /node:_http_server|abortIncoming/.test(a.stack ?? ""),
  );
}

/** @returns {string | null} the line to write, or null to drop it */
function abortLine() {
  const now = Date.now();
  if (now - lastAbortLogAt < ABORT_LOG_EVERY_MS) {
    abortsSkipped++;
    return null;
  }
  lastAbortLogAt = now;
  const skipped = abortsSkipped;
  abortsSkipped = 0;
  return JSON.stringify({
    level: "warn", msg: "client aborted request", name: "request_aborted", ...(skipped ? { suppressed: skipped } : {}), ts: new Date(now).toISOString(),
  });
}

function installJsonConsole() {
  if (globalThis[PATCHED]) return;
  globalThis[PATCHED] = true;
  const original = {
    log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug, trace: console.trace,
  };
  const wrap = (level, out) => (...args) => {
    try {
      if (isClientAbort(args)) {
        const line = abortLine();
        if (line) console.warn.call(console, line);
        return;
      }
      out.call(console, isStructured(args) ? args[0] : toJsonLine(level, args));
    } catch {
      out.call(console, JSON.stringify({ level, msg: "log call failed", ts: new Date().toISOString() }));
    }
  };
  console.log   = wrap("info",  original.log);
  console.info  = wrap("info",  original.info);
  console.warn  = wrap("warn",  original.warn);
  console.error = wrap("error", original.error);
  console.debug = wrap("info",  original.debug);
  // trace prints a stack of its own; the JSON line carries the message only.
  console.trace = wrap("info",  original.log);
}

module.exports = { describeError, installJsonConsole };
