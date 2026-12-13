import { reportError } from "@/lib/log";

// Work that must outlive the HTTP response (a paid generation continues after the browser leaves).
// State lives on globalThis because Next bundles instrumentation.ts and each route separately, so
// module-level variables would be different instances in the SIGTERM handler.
const KEY = Symbol.for("travalbee.background");
type State = { inflight: Set<Promise<unknown>>; cleanups: Set<() => Promise<void>> };
const g = globalThis as typeof globalThis & { [KEY]?: State };
const { inflight, cleanups } = (g[KEY] ??= { inflight: new Set(), cleanups: new Set() });

/** Tracks `p` so a shutdown can wait for it. Rejections are logged, never thrown. */
export function runInBackground(p: Promise<unknown>): void {
  const tracked: Promise<unknown> = p
    .catch((err) => reportError(err, { where: "background" }))
    .finally(() => inflight.delete(tracked));
  inflight.add(tracked);
}

/** Resolves when all tracked work has settled (including work started meanwhile) or after `ms`. */
export async function drainBackground(ms: number): Promise<void> {
  const deadline = new Promise<void>((resolve) => setTimeout(resolve, ms).unref());
  while (inflight.size > 0) {
    const settled = await Promise.race([Promise.allSettled(Array.from(inflight)).then(() => true), deadline.then(() => false)]);
    if (!settled) return;
  }
}

/**
 * Registers what must happen if the process has to exit while a unit of background work is still
 * running (mark it failed, refund what it reserved). Returns an unregister function to call when
 * the work finishes normally.
 */
export function onShutdownTimeout(cleanup: () => Promise<void>): () => void {
  cleanups.add(cleanup);
  return () => { cleanups.delete(cleanup); };
}

/** Runs every registered cleanup (called once the drain deadline has passed), bounded by `ms`. */
export async function runShutdownCleanups(ms: number): Promise<void> {
  const all = Array.from(cleanups).map((cleanup) => cleanup().catch((err) => reportError(err, { where: "shutdown-cleanup" })));
  await Promise.race([Promise.allSettled(all), new Promise((resolve) => setTimeout(resolve, ms).unref())]);
}
