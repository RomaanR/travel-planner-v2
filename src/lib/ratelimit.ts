import { isIP } from "node:net";
import { Redis } from "@upstash/redis";
import { Ratelimit } from "@upstash/ratelimit";
import { isProduction } from "./auth/config.ts";
import { PepperMissingError, tombstoneKeyFromEnv } from "./auth/emailKey.ts";
import { authError } from "./auth/log.ts";

// Redis calls on the public photo, map and analytics routes (the limiters used through limitFailOpen(),
// withinDailyBudget() and withTimeout()) give up after this long and let the request through, so a
// slow (not just a down) Redis cannot stall them. The Upstash client retries on its own, which is why
// a plain try/catch is not enough. The generation lock and the per-user limiters of the paid routes are
// not bounded this way: they fail closed.
const LIMIT_TIMEOUT_MS = 1000;

/** Rejects if `work` takes longer than `ms` (the work itself is not cancelled). */
export async function withTimeout<T>(work: Promise<T>, ms = LIMIT_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export const redis = new Redis({
  url:   process.env.UPSTASH_REDIS_REST_URL!,
  token: process.env.UPSTASH_REDIS_REST_TOKEN!,
});

const ITINERARY_LIMIT = process.env.NODE_ENV === "development" ? 10 : 5;
const ITINERARY_PREFIX =
  process.env.NODE_ENV === "development"
    ? "travalbee:itinerary:development"
    : "travalbee:itinerary";

// 10 generations per user locally, 5 in production, per sliding 1-hour window.
// Keyed by userId (authenticated) or IP address (unauthenticated).
// Unauthenticated requests with no client IP are rejected at the
// route level before reaching this limiter — no shared "anonymous" bucket.
export const ratelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(ITINERARY_LIMIT, "1 h"),
  analytics: false,                      // off on every limiter: the library stores each caller with no expiry
  prefix:    ITINERARY_PREFIX,            // isolated local and production buckets
});

// 60 trips-list fetches per user per sliding 1-hour window.
// Separate from itinerary generation — /api/trips GET is called on every /trips
// page load and must not burn into the user's 5/hr generation quota.
export const tripsRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(60, "1 h"),
  analytics: false,
  prefix:    "travalbee:trips",
});

// 3 support tickets per IP per sliding 1-hour window.
// Public unauthenticated endpoint — IP-keyed to prevent spam bot submissions.
// No shared "anonymous" bucket — a missing client IP is rejected at the route level.
export const supportRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(3, "1 h"),
  analytics: false,
  prefix:    "travalbee:support",
});

// 120 photo proxy requests per IP per sliding 1-hour window.
// /api/photo proxies Google Places photos using MAPS_SERVER_KEY — unlimited calls
// would exhaust quota. 120/hr covers power users generating 4+ itineraries in a
// single session (~25-30 uncached refs each) while blocking automated scrapers.
// Note: CDN-cached photos (30-day TTL) bypass the function entirely and don't
// count against this limit — only fresh/uncached refs hit the rate limiter.
export const photoRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(120, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:photo",
});

// Same one-line JSON shape as src/lib/log.ts. Written inline because the scripts/ tests load this
// file directly, and Node cannot resolve the "@/" alias (or extensionless relative imports) there.
function warn(name: string, fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ ...fields, level: "warn", msg: name, name, ts: new Date().toISOString() }));
}

// ─── Client IP ────────────────────────────────────────────────────────────────
// In production the app only accepts traffic from CloudFront, which sets CloudFront-Viewer-Address
// from the real connection. That is the only header trusted there: x-forwarded-for is
// client-controlled, so ignoring it keeps a spoofed value from choosing the limiter key. Outside
// production (local dev, no proxy) x-forwarded-for's first entry is used so the app stays testable.
//
// ALLOW_UNTRUSTED_CLIENT_IP=true extends that fallback to NODE_ENV=production (and uses 127.0.0.1
// when there is no header at all) so a local `docker run` can be smoke-tested without CloudFront.
// It must NEVER be set in a deployed environment; instrumentation.ts logs a warning if it is.
export function getClientIp(headers: Headers, path?: string): string | null {
  // A repeated header arrives comma-joined; the first entry is the one CloudFront wrote.
  const viewer = headers.get("cloudfront-viewer-address")?.split(",")[0].trim();
  if (viewer) {
    const ip = parseViewerAddress(viewer);
    if (ip) return normalizeIp(ip);
  } else if (process.env.NODE_ENV !== "production" || process.env.ALLOW_UNTRUSTED_CLIENT_IP === "true") {
    const first = headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (first && isIP(first)) return normalizeIp(first);
    return process.env.ALLOW_UNTRUSTED_CLIENT_IP === "true" ? "127.0.0.1" : null;
  }
  warnClientIpMissing(path);
  return null;
}

// CloudFront sends "203.0.113.9:44321" or "[2001:db8::1]:44321"; accept those, a bare address, and
// an unbracketed IPv6 with a trailing port. A value that is already a valid address is never
// stripped (so a bare IPv6 such as "2001:db8::1:443" is not mistaken for address + port).
function parseViewerAddress(value: string): string | null {
  if (isIP(value)) return value;
  const bracketed = value.match(/^\[([^\]]+)\](?::\d{1,5})?$/);
  const ip = bracketed ? bracketed[1] : value.replace(/:\d{1,5}$/, "");
  return isIP(ip) ? ip : null;
}

// A production request with no usable client IP means the proxy is misconfigured. Say so, but at
// most once a minute per process so a flood of such requests cannot flood the log.
let lastIpWarning = 0;
function warnClientIpMissing(path?: string): void {
  const now = Date.now();
  if (now - lastIpWarning < 60_000) return;
  lastIpWarning = now;
  warn("client_ip_missing", { path });
}

// A single IPv6 customer normally controls a whole /64, i.e. billions of addresses, so keying a
// limit on the full address lets one person dodge it just by rotating. IPv6 is reduced to its
// /64 prefix (the first four groups); IPv4 is returned unchanged.
export function normalizeIp(ip: string): string {
  if (!ip.includes(":")) return ip;
  let addr = ip.split("%")[0].toLowerCase();
  // IPv4-mapped (::ffff:1.2.3.4) is really an IPv4 client.
  const mapped = addr.match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (mapped) return mapped[1];
  // Replace a trailing embedded IPv4 with two hex groups so the group count is right.
  const v4 = addr.match(/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const hex = (a: string, b: string) => (((+a) << 8) | +b).toString(16);
    addr = addr.slice(0, addr.length - v4[0].length) + `${hex(v4[1], v4[2])}:${hex(v4[3], v4[4])}`;
  }
  const [head, tail] = addr.split("::");
  const headGroups = head ? head.split(":") : [];
  const tailGroups = tail !== undefined && tail ? tail.split(":") : [];
  const missing = Math.max(0, 8 - headGroups.length - tailGroups.length);
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array(missing).fill("0"), ...tailGroups];
  if (groups.length < 4) return ip;
  return groups.slice(0, 4).map((g) => g.padStart(4, "0")).join(":") + "::/64";
}

// For low-risk public routes (analytics, photo and map proxies): if Redis is unreachable, let the
// request through instead of failing it, and say so in the log (at most once a minute per process).
// Routes that spend real money per call (generation, support) keep failing closed.
// Upstash reports its own timeout as success:true with reason "timeout" (nothing was counted), which is
// the same outage seen from the other side, so it is logged the same way.
let lastLimiterWarning = 0;
function warnLimiterUnavailable(reason: string): void {
  const now = Date.now();
  if (now - lastLimiterWarning < 60_000) return;
  lastLimiterWarning = now;
  warn("ratelimit_unavailable", { reason });
}

export async function limitFailOpen(limiter: Ratelimit, key: string): Promise<boolean> {
  try {
    const result = await limiter.limit(key);
    if (result.reason === "timeout") warnLimiterUnavailable("timeout");
    return result.success;
  } catch (err) {
    warnLimiterUnavailable(err instanceof Error ? err.name : "unknown");
    return true;
  }
}

// ─── Global daily spend ceiling ───────────────────────────────────────────────
// Per-IP limits stop one caller; this stops many callers (botnets, rotating addresses) from
// running up the Anthropic or Google bill. A plain per-day counter in Redis: returns false
// once `max` calls have been used today (UTC). Fails OPEN if Redis is unreachable so a Redis
// outage cannot take the product down. While Redis is down the per-IP limits of the photo and map
// proxies fail open too, so neither protects them then: keep a quota cap on MAPS_SERVER_KEY in Google
// Cloud as the backstop (docs/aws-infra-requirements.md).
export async function withinDailyBudget(name: string, max: number): Promise<boolean> {
  try {
    const key = `travalbee:daily:${name}:${new Date().toISOString().slice(0, 10)}`;
    return await withTimeout((async () => {
      const used = await redis.incr(key);
      if (used === 1) await redis.expire(key, 60 * 60 * 26);
      return used <= max;
    })());
  } catch {
    return true;
  }
}

// Daily caps, overridable from the environment without a deploy.
export const DAILY_CAPS = {
  generations:   Number(process.env.DAILY_CAP_GENERATIONS)   || 300,
  placesLookups: Number(process.env.DAILY_CAP_PLACES)        || 5000,
  photos:        Number(process.env.DAILY_CAP_PHOTOS)        || 20000,
  staticMaps:    Number(process.env.DAILY_CAP_STATICMAPS)    || 2000,
};

// 30 hotel-link lookups per IP per hour (each can trigger one billed Places request).
export const bookingLinkRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(30, "1 h"),
  analytics: false,
  prefix:    "travalbee:booklink",
});

// 60 analytics events per IP per sliding 1-minute window (public, unauthenticated /api/events).
export const eventsRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(60, "1 m"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:events",
});

// 60 page views per IP per sliding 1-minute window (public, unauthenticated /api/analytics/pageview).
export const pageviewRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(60, "1 m"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:pageview",
});

// 10 checkout sessions per user per hour.
export const checkoutRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(10, "1 h"),
  analytics: false,
  prefix:    "travalbee:checkout",
});

// ─── One generation at a time ─────────────────────────────────────────────────
// Prevents parallel generations from the same user or guest racing past the
// quota check. Expires on its own if the function is killed before releasing.
const GENERATION_LOCK_TTL_S = 300; // > longest generation (stream runs up to ~290 s)

const generationLockKey = (identity: string) => `travalbee:generation-lock:${identity}`;

export async function acquireGenerationLock(identity: string): Promise<boolean> {
  const result = await redis.set(generationLockKey(identity), "1", {
    nx: true,
    ex: GENERATION_LOCK_TTL_S,
  });
  return result === "OK";
}

export async function releaseGenerationLock(identity: string): Promise<void> {
  await redis.del(generationLockKey(identity));
}

/** Only words a refusal (409 rather than "no trips"), so an outage answers false and the request stays refused. */
export async function isGenerationRunning(
  identity: string,
  store: { exists(key: string): Promise<number> } = redis,
): Promise<boolean> {
  try {
    return (await store.exists(generationLockKey(identity))) === 1;
  } catch {
    return false;
  }
}

// ─── Guest trips ──────────────────────────────────────────────────────────────
// One trip per 30 days per IP without an account. A plain key, not a sliding window (with a limit of 1
// Upstash's behaves as a fixed one): claimed for 15 minutes while generating, kept for 30 days on
// success, deleted on failure. All three throw when Redis (or the pepper) is unavailable, so the route
// can fail closed.
const GUEST_CLAIM_TTL_S = 15 * 60;
const GUEST_TRIP_TTL_S  = 30 * 24 * 60 * 60;

async function guestTripKey(ip: string): Promise<string> {
  return `travalbee:guest-trip:${process.env.NODE_ENV ?? "development"}:${await tombstoneKeyFromEnv(ip)}`;
}

type GuestStore = {
  set(key: string, value: string, options: { nx: true; ex: number }): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
};

export async function claimGuestTrip(ip: string, store: GuestStore = redis): Promise<boolean> {
  return (await store.set(await guestTripKey(ip), "1", { nx: true, ex: GUEST_CLAIM_TTL_S })) === "OK";
}

export async function confirmGuestTrip(ip: string, store: GuestStore = redis): Promise<void> {
  const key = await guestTripKey(ip);
  try {
    await store.expire(key, GUEST_TRIP_TTL_S);
  } catch {
    await store.expire(key, GUEST_TRIP_TTL_S);
  }
}

export async function releaseGuestTrip(ip: string, store: GuestStore = redis): Promise<void> {
  await store.del(await guestTripKey(ip));
}

// 30 static map requests per IP per sliding 1-hour window.
// /api/staticmap calls Google Static Maps API (MAPS_SERVER_KEY) — ~$2/1000 requests.
// A real user generates one map per PDF export, so 30/hr is more than sufficient.
export const staticmapRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(30, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:staticmap",
});

// ─── Auth limiters (sign-up, sign-in, codes) ──────────────────────────────────
// Fail-closed ones guard account creation and code guessing, so an outage must not open them.
// Fail-open ones only slow credential stuffing (Cognito throttles on its own), so an outage must not
// lock everyone out. Email-keyed limiters use the tombstone-style HMAC, never the raw address.

// 5 sign-ups per IP (IPv6: its /64) per 24 hours. Fail closed.
export const signUpIpRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(5, "24 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:signup-ip",
});

// 5 sign-up / forgot-password requests per email per hour. Fail closed. (Resend has its own, below.)
export const emailActionRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(5, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:email-action",
});

// 5 resend-code requests per email per hour, and 10 per IP per hour. Their own budgets: unauthenticated
// resend calls must not drain the per-email budget that sign-up and forgot-password share. Fail closed.
export const resendEmailRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(5, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:resend-email",
});
export const resendIpRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(10, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:resend-ip",
});

// 30 sign-in attempts per IP per 15 minutes. Fail open.
export const signInIpRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(30, "15 m"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:signin-ip",
});

// 10 sign-in attempts per email per 15 minutes. Fail open.
export const signInEmailRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(10, "15 m"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:signin-email",
});

// 10 confirmation / reset-code verifications per email per hour. Fail closed.
export const codeVerifyRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(10, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:auth:code-verify",
});

// ─── Account profile ──────────────────────────────────────────────────────────
// All fail closed. The username check is public, so it is keyed by IP; the others by user id.
export const usernameCheckRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(30, "10 m"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:account:username-check",
});
export const profileWriteRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(20, "1 h"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:account:profile-write",
});
export const passwordChangeRatelimit = new Ratelimit({
  redis,
  limiter:   Ratelimit.slidingWindow(5, "15 m"),
  analytics: false,
  timeout:   LIMIT_TIMEOUT_MS,
  prefix:    "travalbee:account:password",
});

/** allowed: let the request continue. unavailable: Redis could not answer (allowed then depends on the mode). */
export type LimitOutcome = { allowed: boolean; unavailable: boolean };
type LimiterLike = { limit(key: string): Promise<{ success: boolean; reason?: string }> };

/**
 * Runs one limiter. A Redis error, or Upstash's own timeout (success:true, reason "timeout", nothing
 * counted), is an outage: "open" lets the request through, "closed" refuses it. A real limit hit is
 * { allowed: false, unavailable: false }, so routes can answer 429 for it and 503 for an outage.
 */
export async function checkLimit(limiter: LimiterLike, key: string, mode: "open" | "closed"): Promise<LimitOutcome> {
  try {
    const result = await limiter.limit(key);
    if (result.reason === "timeout") {
      warnLimiterUnavailable("timeout");
      return { allowed: mode === "open", unavailable: true };
    }
    return { allowed: result.success, unavailable: false };
  } catch (err) {
    warnLimiterUnavailable(err instanceof Error ? err.name : "unknown");
    return { allowed: mode === "open", unavailable: true };
  }
}

// An IP already reduced by getClientIp() ends in "/64": reducing it again would mangle it.
const ipLimitKey = (ip: string): string => (ip.endsWith("/64") ? ip : normalizeIp(ip));

// Key building (the pepper may be missing) happens inside the same outage handling as the Redis call.
async function limitWithKey(limiter: LimiterLike, makeKey: () => Promise<string> | string, mode: "open" | "closed"): Promise<LimitOutcome> {
  let key: string;
  try {
    key = await makeKey();
  } catch (err) {
    warnLimiterUnavailable("key");
    // Every sign-up and forgot-password attempt lands here when the pepper is missing: make it loud (throttled).
    if (err instanceof PepperMissingError && isProduction(process.env)) authError("auth_pepper_missing", { cause: "limiter" });
    return { allowed: mode === "open", unavailable: true };
  }
  return checkLimit(limiter, key, mode);
}

export const limitSignUpIp = (ip: string, limiter: LimiterLike = signUpIpRatelimit) =>
  limitWithKey(limiter, () => ipLimitKey(ip), "closed");
export const limitEmailAction = (email: string, limiter: LimiterLike = emailActionRatelimit) =>
  limitWithKey(limiter, () => tombstoneKeyFromEnv(email), "closed");
export const limitResendEmail = (email: string, limiter: LimiterLike = resendEmailRatelimit) =>
  limitWithKey(limiter, () => tombstoneKeyFromEnv(email), "closed");
export const limitResendIp = (ip: string, limiter: LimiterLike = resendIpRatelimit) =>
  limitWithKey(limiter, () => ipLimitKey(ip), "closed");
export const limitCodeVerify = (email: string, limiter: LimiterLike = codeVerifyRatelimit) =>
  limitWithKey(limiter, () => tombstoneKeyFromEnv(email), "closed");
export const limitSignInIp = (ip: string, limiter: LimiterLike = signInIpRatelimit) =>
  limitWithKey(limiter, () => ipLimitKey(ip), "open");
export const limitSignInEmail = (email: string, limiter: LimiterLike = signInEmailRatelimit) =>
  limitWithKey(limiter, () => tombstoneKeyFromEnv(email), "open");
export const limitUsernameCheck = (ip: string, limiter: LimiterLike = usernameCheckRatelimit) =>
  limitWithKey(limiter, () => ipLimitKey(ip), "closed");
export const limitProfileWrite = (userId: string, limiter: LimiterLike = profileWriteRatelimit) =>
  limitWithKey(limiter, () => userId, "closed");
export const limitPasswordChange = (userId: string, limiter: LimiterLike = passwordChangeRatelimit) =>
  limitWithKey(limiter, () => userId, "closed");
