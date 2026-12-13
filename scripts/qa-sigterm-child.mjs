// Child process for scripts/test-sigterm-drain.mjs: boots the real src/instrumentation.ts register() and
// the real src/lib/background.ts, then idles (or holds background work) until SIGTERM arrives.
globalThis.__qaStubs = {};
await import("./qa-register.mjs");
process.env.NEXT_RUNTIME = "nodejs";
const { register } = await import("../src/instrumentation.ts");
const { runInBackground } = await import("../src/lib/background.ts");
await register();

const [mode, arg] = process.argv.slice(2);
if (mode === "busy") {
  runInBackground(new Promise((r) => setTimeout(r, Number(arg))));
} else if (mode === "busy-then-more") {
  // work that starts more work while draining (drain loop must include it)
  runInBackground(new Promise((r) => setTimeout(() => { runInBackground(new Promise((r2) => setTimeout(r2, Number(arg)))); r(); }, 500)));
} else if (mode === "rejecting") {
  runInBackground(new Promise((_, rej) => setTimeout(() => rej(new Error("boom")), Number(arg))));
}
console.log("READY");
setInterval(() => {}, 1 << 30); // keep the loop alive like an HTTP server would
