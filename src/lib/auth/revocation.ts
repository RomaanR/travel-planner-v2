// "Revoked at time T" marker. A signed ID token stays valid for up to 60 minutes after
// sign-out-everywhere or account deletion; routes that spend money or mutate data also check this key
// (one Redis GET) via auth({ checkRevoked: true }) or requireFreshUser() in src/lib/auth.ts. The value
// is the revocation time (epoch seconds): a token issued AT or BEFORE it is revoked, one issued after
// it (a fresh sign-in) is not. It fails OPEN: if Redis is not configured or errors, nobody is treated as
// revoked, and that is logged once. Node runtime only (Upstash over HTTP, via the client ratelimit.ts uses).
import { authWarn } from "./log.ts";
import type { AuthLogger } from "./log.ts";

/** Longer than the 60-minute ID token lifetime. */
export const REVOKED_TTL_S = 2 * 60 * 60;
const REDIS_TIMEOUT_MS = 1000;

export const revokedKey = (sub: string): string => `travalbee:revoked:${sub}`;

export type RevocationStore = {
  get(key: string): Promise<unknown>;
  set(key: string, value: string, opts: { ex: number }): Promise<unknown>;
};

export type RevocationOptions = {
  /** Defaults to the shared Upstash client from ratelimit.ts, when UPSTASH_REDIS_REST_URL/TOKEN are set. */
  store?: RevocationStore | null;
  log?: AuthLogger;
  /** Clock in ms, for tests. */
  now?: () => number;
};

async function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), REDIS_TIMEOUT_MS); })]);
  } finally {
    clearTimeout(timer);
  }
}

async function defaultStore(): Promise<RevocationStore | null> {
  if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) return null;
  const { redis } = await import("../ratelimit.ts");
  return redis;
}

export function createRevocation(opts: RevocationOptions = {}) {
  const log = opts.log ?? authWarn;
  const now = opts.now ?? Date.now;
  let warned = false;
  const warnOnce = (cause: string) => {
    if (warned) return;
    warned = true;
    log("auth_revocation_unavailable", { cause });
  };
  const store = async () => (opts.store !== undefined ? opts.store : await defaultStore());

  return {
    /**
     * True when `sub` was revoked at or after `iat` (the ID token's issued-at, epoch seconds). Without
     * `iat` any marker counts. False on any Redis problem (fail open).
     */
    async isRevoked(sub: string, iat?: number): Promise<boolean> {
      try {
        const s = await store();
        if (!s) { warnOnce("not_configured"); return false; }
        const value = await withTimeout(s.get(revokedKey(sub)));
        if (value === null || value === undefined) return false;
        const revokedAt = Number(value);
        // An unreadable marker still means someone asked for revocation: treat it as revoked.
        const unreadable = String(value).trim() === "" || !Number.isFinite(revokedAt) || revokedAt <= 0;
        return iat === undefined || unreadable ? true : revokedAt >= iat;
      } catch (err) {
        warnOnce(err instanceof Error ? err.name : "error");
        return false;
      }
    },

    /**
     * Marks `sub` revoked as of `at` (epoch seconds, default now), for 2 hours. Returns false (and logs once)
     * when it could not be written.
     */
    async markRevoked(sub: string, at?: number): Promise<boolean> {
      try {
        const s = await store();
        if (!s) { warnOnce("not_configured"); return false; }
        await withTimeout(s.set(revokedKey(sub), String(at ?? Math.floor(now() / 1000)), { ex: REVOKED_TTL_S }));
        return true;
      } catch (err) {
        warnOnce(err instanceof Error ? err.name : "error");
        return false;
      }
    },
  };
}

const shared = createRevocation();
export const isRevoked = (sub: string, iat?: number): Promise<boolean> => shared.isRevoked(sub, iat);
export const markRevoked = (sub: string, at?: number): Promise<boolean> => shared.markRevoked(sub, at);
