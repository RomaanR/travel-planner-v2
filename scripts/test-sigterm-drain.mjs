// QA: SIGTERM drain (src/instrumentation.ts + src/lib/background.ts). Linux/macOS only - Windows cannot deliver SIGTERM
// to a node child. Run on Linux: node --test scripts/test-sigterm-drain.mjs   (e.g. inside a node:22 container).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const CHILD = fileURLToPath(new URL("./qa-sigterm-child.mjs", import.meta.url));
const skip = process.platform === "win32" ? "SIGTERM is not deliverable to node children on Windows" : false;

function run(args, { env = {}, killAfterMs = 700, hardStopMs = 20_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD, ...args], { env: { ...process.env, SHUTDOWN_GRACE_MS: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    let sentAt = 0;
    const hard = setTimeout(() => child.kill("SIGKILL"), hardStopMs);
    const ready = setInterval(() => {
      if (out.includes("READY")) {
        clearInterval(ready);
        setTimeout(() => { sentAt = Date.now(); child.kill("SIGTERM"); }, killAfterMs);
      }
    }, 20);
    child.on("exit", (code, signal) => { clearTimeout(hard); clearInterval(ready); resolve({ code, signal, ms: Date.now() - sentAt, out }); });
  });
}
const lines = (out) => out.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));

test("idle: exits promptly with code 0 and logs draining + complete", { skip }, async () => {
  const r = await run(["idle"], { env: { NEXT_MANUAL_SIG_HANDLE: "true" } });
  assert.equal(r.code, 0);
  assert.ok(r.ms < 1500, `idle shutdown took ${r.ms} ms`);
  const msgs = lines(r.out).map((l) => l.msg);
  assert.deepEqual(msgs, ["shutdown_draining", "shutdown_complete"]);
});

test("in-flight work: exit is delayed until the work settles (not before, not much after)", { skip }, async () => {
  const r = await run(["busy", "3000"], { env: { NEXT_MANUAL_SIG_HANDLE: "true" }, killAfterMs: 500 });
  assert.equal(r.code, 0);
  // work started ~at READY, SIGTERM sent 500 ms later => ~2.5 s of work remains
  assert.ok(r.ms >= 2000, `exited too early (${r.ms} ms) - in-flight work was cut off`);
  assert.ok(r.ms < 4500, `exited too late (${r.ms} ms)`);
});

test("work that spawns more work during the drain is also awaited", { skip }, async () => {
  const r = await run(["busy-then-more", "2500"], { env: { NEXT_MANUAL_SIG_HANDLE: "true" }, killAfterMs: 100 });
  assert.equal(r.code, 0);
  assert.ok(r.ms >= 2500, `exited before nested work finished (${r.ms} ms)`);
});

test("rejecting background work does not block or crash the drain, and is logged as one JSON error line", { skip }, async () => {
  const r = await run(["rejecting", "800"], { env: { NEXT_MANUAL_SIG_HANDLE: "true" }, killAfterMs: 100 });
  assert.equal(r.code, 0);
  const errs = lines(r.out).filter((l) => l.level === "error");
  assert.equal(errs.length, 1);
  assert.equal(errs[0].where, "background");
});

test("without NEXT_MANUAL_SIG_HANDLE the app installs no handler (Next's default applies): node default SIGTERM kills it", { skip }, async () => {
  const r = await run(["busy", "3000"], { env: { NEXT_MANUAL_SIG_HANDLE: "" } });
  assert.equal(r.signal, "SIGTERM");
  assert.ok(r.ms < 1000);
});

test("a repeated SIGTERM (and SIGINT) during the drain is ignored: the in-flight work is still awaited", { skip }, async () => {
  const r = await new Promise((resolve) => {
    const child = spawn(process.execPath, [CHILD, "busy", "3000"], { env: { ...process.env, SHUTDOWN_GRACE_MS: "0", NEXT_MANUAL_SIG_HANDLE: "true" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    let first = 0;
    const hard = setTimeout(() => child.kill("SIGKILL"), 20_000);
    const ready = setInterval(() => {
      if (!out.includes("READY")) return;
      clearInterval(ready);
      first = Date.now();
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGTERM"), 300);
      setTimeout(() => child.kill("SIGINT"), 600);
    }, 20);
    child.on("exit", (code, signal) => { clearTimeout(hard); clearInterval(ready); resolve({ code, signal, ms: Date.now() - first, out }); });
  });
  assert.equal(r.code, 0);
  assert.ok(r.ms >= 2800, `a second signal cut the drain short (${r.ms} ms)`);
  assert.equal(lines(r.out).filter((l) => l.msg === "shutdown_draining").length, 1, "drain logged once");
});

// ── grace period before the drain (ALB deregistration delay) ──────────────────────────────────
test("SHUTDOWN_GRACE_MS: an idle process keeps running for the grace period before it exits", { skip }, async () => {
  const r = await run(["idle"], { env: { NEXT_MANUAL_SIG_HANDLE: "true", SHUTDOWN_GRACE_MS: "1500" } });
  assert.equal(r.code, 0);
  assert.ok(r.ms >= 1500, `exited inside the grace period (${r.ms} ms)`);
  assert.ok(r.ms < 3500, `exit took ${r.ms} ms`);
  assert.equal(lines(r.out).find((l) => l.msg === "shutdown_draining").graceMs, 1500);
});

test("SHUTDOWN_GRACE_MS: work that starts during the grace period is drained too", { skip }, async () => {
  // busy-then-more starts its second 2.5 s job 500 ms after READY, i.e. while the 1 s grace is running or just over
  const r = await run(["busy-then-more", "2500"], { env: { NEXT_MANUAL_SIG_HANDLE: "true", SHUTDOWN_GRACE_MS: "1000" }, killAfterMs: 100 });
  assert.equal(r.code, 0);
  assert.ok(r.ms >= 2700, `exited before the nested work finished (${r.ms} ms)`);
});

test("SHUTDOWN_GRACE_MS: unset or invalid falls back to the 10 s default", { skip }, async () => {
  const r = await run(["idle"], { env: { NEXT_MANUAL_SIG_HANDLE: "true", SHUTDOWN_GRACE_MS: "soon" }, killAfterMs: 100 });
  assert.equal(r.code, 0);
  assert.ok(r.ms >= 9900 && r.ms < 12_000, `default grace not applied (${r.ms} ms)`);
  assert.equal(lines(r.out).find((l) => l.msg === "shutdown_draining").graceMs, 10_000);
});
