// The salt behind the anonymous daily visitor hash. Each UTC day gets a genuinely random salt, created by
// whichever app task asks first and kept in Redis (SET NX, 48 hours) so every task hashes alike. It is not
// derived from any secret in the environment, and it is discarded after two days, so nothing that survives
// (the database rows, the pepper) can recompute it: a visitor of one day cannot be linked to another day.
//
// If Redis cannot answer, the task uses a random salt of its own for the day. That is still unlinkable, but
// two tasks then count the same person twice, so it is logged (once a minute) and retried every minute.
// No `@/` imports: node --test loads this file directly (scripts/test-pageview-salt.mjs).
import { randomBytes } from "node:crypto";

export const SALT_TTL_SECONDS = 48 * 60 * 60;
export const REDIS_TIMEOUT_MS = 1000;
/** How long a task keeps using its own salt before asking Redis again. */
export const FALLBACK_RETRY_MS = 60_000;
const WARN_EVERY_MS = 60_000;

export type SaltStore = {
  set(key: string, value: string, options: { nx: true; ex: number }): Promise<unknown>;
  get(key: string): Promise<unknown>;
};

export type SaltDeps = {
  store: SaltStore;
  /** Fresh random salt; replaceable in tests. */
  random?: () => string;
  now?: () => number;
  /** True in production, where falling back is worth a warning. */
  warnOnFallback?: boolean;
  warn?: (reason: string) => void;
  timeoutMs?: number;
};

// Starts with a letter so Upstash's automatic JSON decoding can never turn it into a number.
const newSalt = () => `salt-${randomBytes(32).toString("hex")}`;

async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** A function from UTC day to that day's salt. Remembers only the current day. */
export function createSaltProvider(deps: SaltDeps): (day: string) => Promise<string> {
  const { store, random = newSalt, now = Date.now, warn = () => {}, timeoutMs = REDIS_TIMEOUT_MS } = deps;
  let shared: { day: string; salt: string } | null = null;
  let own: { day: string; salt: string; retryAt: number } | null = null;
  let pending: { day: string; promise: Promise<string> } | null = null;
  let lastWarning = 0;

  async function fromRedis(day: string): Promise<string> {
    const key = `travalbee:pageview-salt:${day}`;
    const candidate = random();
    const created = await within(store.set(key, candidate, { nx: true, ex: SALT_TTL_SECONDS }), timeoutMs);
    if (created === "OK") return candidate;
    const existing = await within(store.get(key), timeoutMs);
    if (typeof existing === "string" && existing) return existing;
    throw new Error("no salt in redis");
  }

  async function resolve(day: string): Promise<string> {
    try {
      const salt = await fromRedis(day);
      shared = { day, salt };
      own = null;
      return salt;
    } catch (err) {
      if (!own || own.day !== day) own = { day, salt: random(), retryAt: 0 };
      own.retryAt = now() + FALLBACK_RETRY_MS;
      if (deps.warnOnFallback && now() - lastWarning >= WARN_EVERY_MS) {
        lastWarning = now();
        warn(err instanceof Error ? err.message : "unknown");
      }
      return own.salt;
    }
  }

  return async function saltFor(day: string): Promise<string> {
    if (shared?.day === day) return shared.salt;
    if (own?.day === day && now() < own.retryAt) return own.salt;
    // One lookup at a time: a burst of first views of the day must not create several salts.
    if (pending?.day !== day) {
      const promise = resolve(day).finally(() => { if (pending?.promise === promise) pending = null; });
      pending = { day, promise };
    }
    return pending.promise;
  };
}
