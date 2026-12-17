// POST /api/analytics/pageview, with its collaborators passed in so a test can drive it without Redis or a
// database (the route file wires the real ones). No `@/` imports: node --test loads this file directly.
import { allowedHosts, type AuthEnv } from "./auth/config.ts";
import { checkSameOriginJson } from "./auth/csrf.ts";
import { buildPageView, MAX_PAGEVIEW_BODY_BYTES, ownHostnames, PageViewSchema, type PageViewRow } from "./pageview.ts";
import { readBodyLimited } from "./readBody.ts";

export type PageViewDeps = {
  env: AuthEnv;
  /** Resolves true when this client may record another page view now (the rate limiter). */
  limit(ip: string): Promise<boolean>;
  /** The random salt of a UTC day (src/lib/pageviewSalt.ts). */
  salt(day: string): Promise<string>;
  save(row: PageViewRow): Promise<void>;
  /** How long a save may take before it is given up on (default 2 s). */
  saveTimeoutMs?: number;
  clientIp(headers: Headers): string | null;
  /** Called with the error when a save fails; the response is not affected. */
  onSaveError(err: unknown): void;
  now(): Date;
};

export const SAVE_TIMEOUT_MS = 2000;

/** Rejects when `work` takes longer than `ms`. The work itself is not cancelled; the caller just stops waiting. */
async function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/** The public host names this site answers to: the allowlist, the Host header and the canonical domain. */
function siteHosts(headers: Headers, env: AuthEnv): string[] {
  return ownHostnames([...allowedHosts(env), headers.get("host"), "travalbee.com"]);
}

// Analytics is best effort: whatever happens (rejected, filtered, rate limited, malformed, database down)
// the answer is 204, so the browser never reacts to it. Only same-origin application/json is processed:
// a cross-site form post cannot set that content type or the Origin header without a CORS preflight,
// which this route does not answer, so it cannot inject views.
export async function handlePageView(req: Request, deps: PageViewDeps): Promise<Response> {
  try {
    if (checkSameOriginJson(req, deps.env).ok) {
      const text = await readBodyLimited(req, MAX_PAGEVIEW_BODY_BYTES);
      const parsed = text === null ? null : PageViewSchema.safeParse(JSON.parse(text));
      if (parsed?.success) {
        const ip = deps.clientIp(req.headers);
        const row = await buildPageView({
          body: parsed.data,
          userAgent: req.headers.get("user-agent"),
          countryHeader: req.headers.get("cloudfront-viewer-country"),
          ip,
          ownHosts: siteHosts(req.headers, deps.env),
          salt: deps.salt,
          now: deps.now(),
        });
        // Bots and paths that are not stored never reach the limiter or the database.
        if (row && (await deps.limit(ip ?? "unknown"))) {
          try {
            // A stalled database must not hold this request (and its pooled connection) open.
            await withDeadline(deps.save(row), deps.saveTimeoutMs ?? SAVE_TIMEOUT_MS);
          } catch (err) {
            deps.onSaveError(err);
          }
        }
      }
    }
  } catch {
    // Malformed JSON: analytics is best effort.
  }
  return new Response(null, { status: 204 });
}
