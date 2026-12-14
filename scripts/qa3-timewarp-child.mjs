// Child for scripts/test-qa3.mjs: the real src/instrumentation.ts + src/lib/background.ts with every setTimeout
// shortened 20x, so the full 115 s shutdown budget (10 s grace + 99 s drain + 5 s cleanup + 1 s flush) plays out in ~5.5 s.
// It holds one background job that never settles and registers one shutdown cleanup, like a generation the model never finishes.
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
onShutdownTimeout(async () => { console.log(JSON.stringify({ level: "info", name: "qa_cleanup_ran", ts: new Date().toISOString() })); });
console.log("READY");
setInterval(() => {}, 1 << 30);
