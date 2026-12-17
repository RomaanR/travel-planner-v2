// Pure logic of first-party page-view analytics (route: src/app/api/analytics/pageview, dashboard:
// /admin/traffic). Nothing here touches the network or the database, and there are no `@/` imports, so
// `node --test` loads it directly (scripts/test-pageview.mjs).
//
// Privacy rules this file enforces: no cookie and no stored identifier; the raw IP and the raw user
// agent are only ever fed into a hash whose salt is random, kept for two days and different every UTC
// day (src/lib/pageviewSalt.ts), and only the parsed device, browser and OS families are kept; a path
// is one of the site's own routes, never a query string or an id.
import { createHash } from "node:crypto";
import { z } from "zod";

/** Largest /api/analytics/pageview body we read; a real one is a few hundred bytes. */
export const MAX_PAGEVIEW_BODY_BYTES = 4096;

export const PageViewSchema = z.object({
  path:        z.string().min(1).max(500),
  referrer:    z.string().max(2048).optional(),
  utmSource:   z.string().max(200).optional(),
  utmMedium:   z.string().max(200).optional(),
  utmCampaign: z.string().max(200).optional(),
});
export type PageViewBody = z.infer<typeof PageViewSchema>;

export type Device = "desktop" | "mobile" | "tablet";

export type PageViewRow = {
  createdAt: Date;
  day: Date;
  path: string;
  country: string;
  device: Device;
  browser: string;
  os: string;
  referrerHost: string | null;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  visitorHash: string;
};

// ─── Bots ─────────────────────────────────────────────────────────────────────

const BOT_PATTERN = new RegExp(
  [
    "\\bbot", "bot\\b", "crawl", "spider", "slurp", "scrap", "headless", "phantom", "puppeteer", "playwright", "selenium",
    "lighthouse", "page ?speed", "gtmetrix", "pingdom", "uptime", "health.?check", "preview", "fetch", "inspectiontool",
    "facebookexternalhit", "whatsapp", "telegram", "discord", "embedly", "curl", "wget", "python", "java/", "go-http",
    "okhttp", "axios", "libwww", "httpclient", "postman", "ahrefs", "semrush", "monitor", "ptst", "webpagetest",
  ].join("|"),
  "i",
);

// "bot" is matched at a word edge ("Googlebot/2.1", "Botify"), which also catches the Cubot phone brand.
const NOT_A_BOT = /\bcubot\b/gi;

/**
 * Crawlers, headless browsers, link-preview fetchers and scripted clients. Browsers start "Mozilla/", except
 * Opera Mini and Opera Mobile (Presto), which start "Opera/"; any other user agent is a script.
 */
export function isBot(userAgent: string | null | undefined): boolean {
  const ua = userAgent?.trim() ?? "";
  if (!ua.startsWith("Mozilla/") && !ua.startsWith("Opera/")) return true;
  return BOT_PATTERN.test(ua.replace(NOT_A_BOT, ""));
}

// ─── User agent ───────────────────────────────────────────────────────────────

export type ParsedUserAgent = { device: Device; browser: string; os: string };

function browserFamily(ua: string): string {
  if (/FBAN|FBAV|Instagram|MicroMessenger|TikTok|musical_ly|Snapchat|\bLine\//.test(ua)) return "In-app browser";
  if (/\bEdgA?\/|\bEdg\/|EdgiOS\//.test(ua)) return "Edge";
  if (/\bOPR\/|\bOPT\/|Opera/.test(ua)) return "Opera";
  if (/SamsungBrowser\//.test(ua)) return "Samsung Internet";
  if (/Firefox\/|FxiOS\//.test(ua)) return "Firefox";
  if (/Chrome\/|CriOS\//.test(ua)) return "Chrome";
  if (/Safari\//.test(ua) && /Version\//.test(ua)) return "Safari";
  // An iOS web view (an app showing a page) has WebKit and "Mobile/" but no "Safari/".
  if (/AppleWebKit/.test(ua) && /Mobile\//.test(ua)) return "In-app browser";
  return "Other";
}

function osFamily(ua: string): string {
  if (/iPhone|iPad|iPod/.test(ua)) return "iOS";
  if (/Android/.test(ua)) return "Android";
  if (/CrOS/.test(ua)) return "ChromeOS";
  if (/Windows/.test(ua)) return "Windows";
  if (/Macintosh|Mac OS X/.test(ua)) return "macOS";
  if (/Linux|X11/.test(ua)) return "Linux";
  return "Other";
}

function deviceClass(ua: string): Device {
  // An Android phone says "Mobile"; an Android tablet does not. Opera Mini says neither.
  if (/Opera M(ini|obi)/.test(ua)) return "mobile";
  if (/iPad|Tablet|PlayBook|Kindle|Silk\/|(Android(?!.*Mobile))/.test(ua)) return "tablet";
  if (/iPhone|iPod|Mobi|Windows Phone/.test(ua)) return "mobile";
  return "desktop";
}

export function parseUserAgent(userAgent: string): ParsedUserAgent {
  const ua = userAgent.slice(0, 512);
  return { device: deviceClass(ua), browser: browserFamily(ua), os: osFamily(ua) };
}

// ─── Country ──────────────────────────────────────────────────────────────────

export const UNKNOWN_COUNTRY = "XX";

/** The CloudFront-Viewer-Country header: two letters A-Z, else "XX". ("T1" for Tor is not letters; "ZZ" is "unknown" in ISO 3166.) */
export function countryFromHeader(value: string | null | undefined): string {
  const code = value?.trim().toUpperCase() ?? "";
  return /^[A-Z]{2}$/.test(code) && code !== "ZZ" ? code : UNKNOWN_COUNTRY;
}

// ─── Paths ────────────────────────────────────────────────────────────────────

/** Where every path that is not one of the site's routes is counted (404s, scanners, typos). */
export const OTHER_PATH = "/[other]";

/** The site's own pages without a dynamic segment. scripts/test-pageview.mjs fails when src/app gains a page that is not listed. */
export const STATIC_PATHS: readonly string[] = [
  "/", "/account", "/cookies", "/curate", "/dashboard", "/faq", "/itinerary", "/news", "/pricing", "/privacy",
  "/refunds", "/sample", "/stream-test", "/support", "/terms", "/trips", "/welcome",
];

/** First segment of a page with one dynamic segment, and what that segment is stored as. */
export const DYNAMIC_PATHS: Readonly<Record<string, string>> = { trips: "[id]", shared: "[id]", news: "[slug]" };

const MAX_PATH_LENGTH = 200;
const PATH_CHARS = /^[A-Za-z0-9\-._~%/]+$/;

/**
 * The path to store, or null when nothing should be stored (not a path, or an /admin or /api one). Query
 * string and fragment are dropped. Only the site's own routes are kept, with trip, share and news ids and
 * slugs replaced (/trips/[id], /shared/[id], /news/[slug]); every other path becomes "/[other]".
 */
export function normalizePath(raw: string): string | null {
  const path = raw.split(/[?#]/)[0];
  if (!path.startsWith("/")) return null;
  if (/^\/(?:admin|api)(?:[/%]|$)/i.test(path)) return null;
  if (path.length > MAX_PATH_LENGTH || !PATH_CHARS.test(path)) return OTHER_PATH;
  const segments = path.split("/").filter(Boolean);
  const known = "/" + segments.join("/");
  if (STATIC_PATHS.includes(known)) return known;
  if (segments.length === 2 && Object.hasOwn(DYNAMIC_PATHS, segments[0])) return `/${segments[0]}/${DYNAMIC_PATHS[segments[0]]}`;
  return OTHER_PATH;
}

// ─── Referrer and campaign ────────────────────────────────────────────────────

const stripWww = (host: string) => host.toLowerCase().replace(/^www\./, "");

/** Host names (no port) of this site, from AUTH_ALLOWED_HOSTS-style "host[:port]" entries. */
export function ownHostnames(hosts: readonly (string | null | undefined)[]): string[] {
  return hosts.filter((h): h is string => !!h).map((h) => stripWww(h.trim().replace(/:\d{1,5}$/, ""))).filter(Boolean);
}

// A dotted host name: labels of letters, digits and hyphens, a last label of letters (or punycode).
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])$/;

/** What a referrer that is not a valid host name is counted as. */
export const OTHER_REFERRER = "other";

/**
 * The referring site's host (no "www.", no path or query), null for none, a non-web scheme, or this site
 * itself, and "other" for anything that is not shaped like a host name (an IP address, a single label, junk).
 */
export function referrerHost(referrer: string | null | undefined, ownHosts: readonly string[]): string | null {
  if (!referrer) return null;
  try {
    const url = new URL(referrer);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    const host = stripWww(url.hostname);
    if (!host || ownHosts.includes(host)) return null;
    return HOSTNAME.test(host) ? host : OTHER_REFERRER;
  } catch {
    return null;
  }
}

/** A utm_* value: trimmed, lower-cased, at most 64 characters of plain text; null when empty or odd (no "@" and the like). */
export function cleanUtm(value: string | null | undefined): string | null {
  const text = value?.trim().toLowerCase().slice(0, 64) ?? "";
  return /^[a-z0-9][a-z0-9 _.+:/-]*$/.test(text) ? text : null;
}

// ─── Visitor hash ─────────────────────────────────────────────────────────────

/** UTC calendar day, "YYYY-MM-DD". */
export const utcDay = (date: Date): string => date.toISOString().slice(0, 10);

/** sha256(dailySalt + ip + userAgent), 32 hex characters. The only thing kept of the IP and user agent. */
export function visitorHash(salt: string, ip: string, userAgent: string): string {
  return createHash("sha256").update(`${salt}|${ip}|${userAgent}`).digest("hex").slice(0, 32);
}

// ─── Putting it together ──────────────────────────────────────────────────────

export type PageViewInput = {
  body: PageViewBody;
  userAgent: string | null;
  countryHeader: string | null;
  ip: string | null;
  ownHosts: readonly string[];
  /** The random salt of a UTC day, "YYYY-MM-DD" (src/lib/pageviewSalt.ts). Not called for views that are not stored. */
  salt(day: string): Promise<string>;
  now: Date;
};

/** The row to store, or null for a bot, an empty user agent or a path that is not worth storing. */
export async function buildPageView(input: PageViewInput): Promise<PageViewRow | null> {
  const { body, userAgent, now } = input;
  if (!userAgent || isBot(userAgent)) return null;
  const path = normalizePath(body.path);
  if (!path) return null;

  const day = utcDay(now);
  return {
    createdAt: now,
    day: new Date(`${day}T00:00:00.000Z`),
    path,
    country: countryFromHeader(input.countryHeader),
    ...parseUserAgent(userAgent),
    referrerHost: referrerHost(body.referrer, input.ownHosts),
    utmSource: cleanUtm(body.utmSource),
    utmMedium: cleanUtm(body.utmMedium),
    utmCampaign: cleanUtm(body.utmCampaign),
    visitorHash: visitorHash(await input.salt(day), input.ip ?? "unknown", userAgent.slice(0, 512)),
  };
}
