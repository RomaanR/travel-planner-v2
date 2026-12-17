// Live email lookup for the admin Users table. Emails live in Cognito only; this reads them for display and
// keeps nothing but a short in-memory cache. SERVER ONLY, admin pages only: import it from nothing else
// (scripts/test-admin-user-emails.mjs checks that). Never log an email or an id.
import { adminFindUserBySub, adminGetUser, createAdminSend, type AdminSend } from "../auth/admin.ts";
import type { AuthEnv } from "../auth/config.ts";

export type EmailLookup = { kind: "email"; email: string } | { kind: "legacy" } | { kind: "unavailable" };

export const EMAIL_CONCURRENCY = 5;
export const EMAIL_TIMEOUT_MS = 2_000;
/** The whole batch: when it is spent, the ids not yet asked become Unavailable. */
export const EMAIL_DEADLINE_MS = 4_000;
export const EMAIL_CACHE_TTL_MS = 5 * 60_000;
export const EMAIL_CACHE_MAX = 500;

// A Cognito `sub` is a UUID. Older rows (Clerk-era `user_...`, short alphanumerics) are not, and are never asked.
const SUB_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export type EmailLookupOptions = {
  env?: AuthEnv;
  /** Test seam: replaces the real Cognito client's send(). */
  send?: AdminSend;
  now?: () => number;
  timeoutMs?: number;
  deadlineMs?: number;
  concurrency?: number;
  /** Receives event names and counts only. */
  log?: (name: string, fields: Record<string, unknown>) => void;
};

class LookupTimeout extends Error {
  override name = "LookupTimeout";
}

/** Runs `work` with a signal that is aborted when `ms` pass, so a timed-out Cognito call is cancelled, not left running. */
function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new LookupTimeout("timed out"));
    }, ms);
  });
  return Promise.race([work(controller.signal), limit]).finally(() => clearTimeout(timer));
}

const errorName = (e: unknown): string => String((e as { name?: unknown } | null)?.name ?? "unknown").slice(0, 64);

/** One lookup service per process: it owns the cache. Returns the result for every distinct id asked for. */
export function createEmailLookup(opts: EmailLookupOptions = {}) {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? EMAIL_TIMEOUT_MS;
  const deadlineMs = opts.deadlineMs ?? EMAIL_DEADLINE_MS;
  const concurrency = Math.max(1, opts.concurrency ?? EMAIL_CONCURRENCY);
  const log = opts.log ?? (() => {});
  const cache = new Map<string, { result: EmailLookup; expires: number }>();

  const configured = () => Boolean(env.COGNITO_REGION?.trim() && env.COGNITO_USER_POOL_ID?.trim());

  function remember(id: string, result: EmailLookup) {
    cache.delete(id);
    // Insertion order is age order, so the first key is the oldest.
    while (cache.size >= EMAIL_CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(id, { result, expires: now() + EMAIL_CACHE_TTL_MS });
  }

  /** AdminGetUser first; a federated user it cannot resolve is looked up by sub. null: unknown to both. */
  async function findEmail(id: string, send: AdminSend, signal: AbortSignal): Promise<{ email: string | null } | null> {
    try {
      return await adminGetUser(id, { env, send, signal });
    } catch (e) {
      if (errorName(e) !== "UserNotFoundException") throw e;
    }
    return adminFindUserBySub(id, { env, send, signal });
  }

  return async function lookupEmails(ids: readonly string[]): Promise<Map<string, EmailLookup>> {
    const out = new Map<string, EmailLookup>();
    const todo: string[] = [];
    for (const id of Array.from(new Set(ids))) {
      if (!SUB_PATTERN.test(id)) { out.set(id, { kind: "legacy" }); continue; }
      const hit = cache.get(id);
      if (hit && hit.expires > now()) { out.set(id, hit.result); continue; }
      todo.push(id);
    }
    if (todo.length === 0) return out;
    if (!configured()) {
      log("admin_user_emails_unconfigured", { users: todo.length });
      for (const id of todo) out.set(id, { kind: "unavailable" });
      return out;
    }

    // A client per batch: a failed start is never remembered. The deadline uses the real clock, not `now`.
    const send = opts.send ?? createAdminSend(env);
    const deadline = Date.now() + deadlineMs;
    const failures: Record<string, number> = Object.create(null);
    const queue = [...todo];
    const fail = (name: string) => failures[name] = (failures[name] ?? 0) + 1;
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          out.set(id, { kind: "unavailable" });
          fail("DeadlineExceeded");
          continue;
        }
        try {
          // One time limit for the id, covering both Cognito calls, and never past the batch deadline.
          const found = await withTimeout((signal) => findEmail(id, send, signal), Math.min(timeoutMs, remaining));
          if (found === null) {
            const result: EmailLookup = { kind: "legacy" };
            remember(id, result);
            out.set(id, result);
          } else if (found.email) {
            const result: EmailLookup = { kind: "email", email: found.email };
            remember(id, result);
            out.set(id, result);
          } else {
            out.set(id, { kind: "unavailable" });
            fail("NoEmailAttribute");
          }
        } catch (e) {
          out.set(id, { kind: "unavailable" });
          fail(errorName(e));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));

    const failed = Object.values(failures).reduce((a, b) => a + b, 0);
    if (failed > 0) log("admin_user_emails_failed", { failed, asked: todo.length, errors: { ...failures } });
    return out;
  };
}
