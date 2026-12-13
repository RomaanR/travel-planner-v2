// Child for scripts/test-qa4.mjs: like qa3-timewarp-child.mjs (every setTimeout shortened 20x) but the registered shutdown
// cleanup is SLOW (3 s real = 150 ms here, longer than the 1 s flush = 50 ms here), like a refund + CostLog write that
// is still in flight when the drain deadline passes. The process must wait for it before it exits.
const SCALE = 20;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, (ms ?? 0) / SCALE, ...rest);
globalThis.__qaStubs = {};
await import("./qa-register.mjs");
process.env.NEXT_RUNTIME = "nodejs";
const { register } = await import("../src/instrumentation.ts");
const { runInBackground, onShutdownTimeout } = await import("../src/lib/background.ts");
await register();
runInBackground(new Promise(() => {}));
onShutdownTimeout(async () => {
  await new Promise((r) => setTimeout(r, 3000));
  console.log(JSON.stringify({ level: "info", name: "qa_cleanup_finished", ts: new Date().toISOString() }));
});
console.log("READY");
setInterval(() => {}, 1 << 30);
