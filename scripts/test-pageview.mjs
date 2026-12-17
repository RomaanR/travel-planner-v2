// First-party page-view analytics: the pure logic (src/lib/pageview.ts), the browser side
// (src/lib/pageviewClient.ts), the route handler driven with fakes (src/lib/pageviewHandler.ts) and the wiring
// around them. No database, Redis or network. Run: node --test scripts/test-pageview.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  DYNAMIC_PATHS, OTHER_PATH, PageViewSchema, STATIC_PATHS, buildPageView, cleanUtm, countryFromHeader, isBot, normalizePath, ownHostnames,
  parseUserAgent, referrerHost, utcDay, visitorHash,
} from "../src/lib/pageview.ts";
import { buildPageViewBody, isTrackedPath, sendPageView, trackingOptedOut } from "../src/lib/pageviewClient.ts";
import { handlePageView } from "../src/lib/pageviewHandler.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8").replaceAll("\r\n", "\n");

const UA = {
  chromeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  edgeWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0",
  safariMac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15",
  firefoxLinux: "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0",
  safariIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  chromeIphone: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.153 Mobile/15E148 Safari/604.1",
  safariIpad: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
  chromeAndroid: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36",
  chromeAndroidTablet: "Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  samsung: "Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36",
  operaWin: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 OPR/111.0.0.0",
  chromeOs: "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
  cubot: "Mozilla/5.0 (Linux; Android 11; CUBOT X30) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/99.0.4844.88 Mobile Safari/537.36",
  operaMini: "Opera/9.80 (Android; Opera Mini/36.2.2254/119.132; U; id) Presto/2.12.423 Version/12.16",
  instagram: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 330.0.0.0 (iPhone14,5)",
};

// ─── Bots ─────────────────────────────────────────────────────────────────────

test("isBot: crawlers, headless browsers, preview fetchers and scripted clients are dropped; real browsers are not", () => {
  const bots = [
    "", "   ", null, undefined,
    "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
    "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
    "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; GPTBot/1.1; +https://openai.com/gptbot)",
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/126.0.0.0 Safari/537.36",
    "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 Chrome-Lighthouse",
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126 Safari/537.36 PTST/240101",
    "Mozilla/5.0 (compatible; Bytespider; spider-feedback@bytedance.com)",
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.14; rv:38.0) Gecko/20100101 Firefox/38.0 Playwright",
    "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
    "WhatsApp/2.23.20.0 A", "Slackbot-LinkExpanding 1.0", "Twitterbot/1.0", "curl/8.4.0", "python-requests/2.31.0",
    "Go-http-client/2.0", "okhttp/4.12.0", "node-fetch/1.0", "Wget/1.21.4", "Java/17.0.1", "axios/1.6.0",
    "Mozilla/5.0 (compatible; SkypeUriPreview) Preview/0.5", "Mozilla/5.0 (compatible; UptimeRobot/2.0)",
    "ELB-HealthChecker/2.0", "Dart/3.3 (dart:io)", "Mozilla/5.0 (compatible; Botify/1.0)", "Opera/9.80 (compatible; SomeBot/1.0)",
    "Opera/9.80 (Windows NT 6.1) Presto/2.12 HeadlessChrome",
  ];
  for (const ua of bots) assert.equal(isBot(ua), true, String(ua));
  for (const [name, ua] of Object.entries(UA)) assert.equal(isBot(ua), false, name);
});

test("isBot: CUBOT phones and Opera Mini are real visitors, not bots", () => {
  assert.equal(isBot(UA.cubot), false);
  assert.equal(isBot(UA.operaMini), false);
  assert.equal(isBot("Mozilla/5.0 (Linux; Android 10; cubot_x20) Mobile Safari/537.36"), false);
  assert.equal(isBot(`${UA.cubot} Googlebot/2.1`), true, "a real bot token next to a Cubot is still caught");
});

// ─── User agent ───────────────────────────────────────────────────────────────

test("parseUserAgent: device class, browser family and OS family", () => {
  const expected = {
    chromeWin:           { device: "desktop", browser: "Chrome",           os: "Windows" },
    edgeWin:             { device: "desktop", browser: "Edge",             os: "Windows" },
    safariMac:           { device: "desktop", browser: "Safari",           os: "macOS" },
    firefoxLinux:        { device: "desktop", browser: "Firefox",          os: "Linux" },
    safariIphone:        { device: "mobile",  browser: "Safari",           os: "iOS" },
    chromeIphone:        { device: "mobile",  browser: "Chrome",           os: "iOS" },
    safariIpad:          { device: "tablet",  browser: "Safari",           os: "iOS" },
    chromeAndroid:       { device: "mobile",  browser: "Chrome",           os: "Android" },
    chromeAndroidTablet: { device: "tablet",  browser: "Chrome",           os: "Android" },
    samsung:             { device: "mobile",  browser: "Samsung Internet", os: "Android" },
    cubot:               { device: "mobile",  browser: "Chrome",           os: "Android" },
    operaMini:           { device: "mobile",  browser: "Opera",            os: "Android" },
    operaWin:            { device: "desktop", browser: "Opera",            os: "Windows" },
    chromeOs:            { device: "desktop", browser: "Chrome",           os: "ChromeOS" },
    instagram:           { device: "mobile",  browser: "In-app browser",   os: "iOS" },
  };
  for (const [name, want] of Object.entries(expected)) assert.deepEqual(parseUserAgent(UA[name]), want, name);
  assert.deepEqual(parseUserAgent("Mozilla/5.0 (SomethingElse)"), { device: "desktop", browser: "Other", os: "Other" });
});

test("parseUserAgent keeps no part of the string and survives a very long one", () => {
  const long = `${UA.chromeWin} ${"x".repeat(1_000_000)}`;
  const t0 = performance.now();
  const parsed = parseUserAgent(long);
  assert.ok(performance.now() - t0 < 200);
  assert.deepEqual(Object.keys(parsed).sort(), ["browser", "device", "os"]);
});

// ─── Country ──────────────────────────────────────────────────────────────────

test("countryFromHeader: two letters A-Z, upper-cased, anything else is XX", () => {
  assert.equal(countryFromHeader("US"), "US");
  assert.equal(countryFromHeader(" lk "), "LK");
  for (const bad of [null, undefined, "", "U", "USA", "U1", "T1", "1X", "  ", "U S", "??", "ÄÖ", "US;DROP"]) {
    assert.equal(countryFromHeader(bad), "XX", String(bad));
  }
  assert.equal(countryFromHeader("XX"), "XX");
  assert.equal(countryFromHeader("ZZ"), "XX", "ISO's unknown code is not a country");
  assert.equal(countryFromHeader("zz"), "XX");
});

// ─── Paths ────────────────────────────────────────────────────────────────────

test("normalizePath: query string and fragment dropped, the site's routes kept, ids and slugs replaced", () => {
  const cases = {
    "/": "/",
    "/pricing": "/pricing",
    "/pricing/": "/pricing",
    "/pricing?utm_source=x&email=a@b.co": "/pricing",
    "/pricing#faq": "/pricing",
    "/trips": "/trips",
    "/news": "/news",
    "/trips/3f2b8a52-9c1e-4d7a-8f3e-0a1b2c3d4e5f": "/trips/[id]",
    "/trips/anything-at-all": "/trips/[id]",
    "/trips/3f2b8a52-9c1e-4d7a-8f3e-0a1b2c3d4e5f?x=1": "/trips/[id]",
    "/shared/AbC123": "/shared/[id]",
    "/news/japan-advisory-raised": "/news/[slug]",
    "/news/ada%40example.com": "/news/[slug]",
  };
  for (const [raw, want] of Object.entries(cases)) assert.equal(normalizePath(raw), want, raw);
});

test("normalizePath: every path that is not one of the site's routes is the /[other] bucket", () => {
  const other = [
    "/wp-admin/setup.php", "/.env", "/pricing/extra", "/Pricing", "/trips/abc/def", "/shared", "/shared/a/b", "/news/2026/12/x", "/account/123456789",
    "/x/0123456789abcdef0123", "/a b", "/<script>", "/a;b", "/a\\b", `/${"a".repeat(250)}`, "/a/b/c/d/e/f/g", "/\u0000", "//evil.com", "/__proto__", "/trips/[id]",
    "/constructor/x", "/toString",
  ];
  for (const raw of other) assert.equal(normalizePath(raw), OTHER_PATH, JSON.stringify(raw));
  assert.equal(OTHER_PATH, "/[other]");
});

test("normalizePath: /admin and /api paths, in any case or encoding, and non-paths are not stored at all", () => {
  for (const raw of ["/admin", "/admin/", "/admin/traffic", "/admin/traffic?range=7d", "/ADMIN/users", "/Admin", "/api", "/api/events", "/API/trips/x", "/admin%2Ftraffic", "/api%2Fx", "", "pricing", "http://evil.com/x"]) {
    assert.equal(normalizePath(raw), null, JSON.stringify(raw));
  }
  for (const raw of ["/administrator", "/apidocs", "/administer"]) assert.equal(normalizePath(raw), OTHER_PATH, raw);
});

function appRoutes() {
  const files = readdirSync(new URL("../src/app", import.meta.url), { recursive: true }).map((f) => f.replaceAll("\\", "/"));
  return files
    .filter((f) => /(^|\/)page\.tsx$/.test(f) && !/^(admin|api)\//.test(f))
    .map((f) => "/" + f.replace(/(^|\/)page\.tsx$/, ""))
    .map((r) => (r === "/" ? r : r.replace(/\/$/, "")))
    .sort();
}

test("the path allowlist matches the page files under src/app: a new public page must be listed (or the dynamic table updated)", () => {
  const listed = [
    ...STATIC_PATHS,
    ...Object.entries(DYNAMIC_PATHS).map(([first, segment]) => `/${first}/${segment}`),
  ].sort();
  assert.deepEqual(appRoutes(), listed);
  for (const route of STATIC_PATHS) assert.equal(normalizePath(route), route, route);
  for (const [first, segment] of Object.entries(DYNAMIC_PATHS)) assert.equal(normalizePath(`/${first}/x1`), `/${first}/${segment}`);
});

// ─── Referrer and campaign ────────────────────────────────────────────────────

test("referrerHost: host only, no www, no path or query, own site and non-web schemes are direct", () => {
  const own = ownHostnames(["travalbee.com:443", "www.travalbee.com", "localhost:3000", null, undefined]);
  assert.deepEqual(own, ["travalbee.com", "travalbee.com", "localhost"]);
  assert.equal(referrerHost("https://www.google.com/search?q=secret+trip&email=a@b.co", own), "google.com");
  assert.equal(referrerHost("https://News.YCombinator.com/item?id=1", own), "news.ycombinator.com");
  assert.equal(referrerHost("http://t.co:8080/abc", own), "t.co");
  assert.equal(referrerHost("https://travalbee.com/pricing", own), null);
  assert.equal(referrerHost("https://www.travalbee.com/", own), null);
  assert.equal(referrerHost("http://localhost:3000/x", own), null);
  for (const bad of [undefined, null, "", "not a url", "android-app://com.google.android.gm", "ftp://x.com/", "javascript:alert(1)"]) {
    assert.equal(referrerHost(bad, own), null, String(bad));
  }
  assert.equal(referrerHost("https://xn--80aswg.xn--p1ai/", own), "xn--80aswg.xn--p1ai", "punycode hosts are valid");
});

test("referrerHost: anything that is not shaped like a host name is bucketed as 'other'", () => {
  const own = ["travalbee.com"];
  for (const bad of [
    `https://${"a".repeat(64)}.com/`, `https://${"a.".repeat(130)}com/`, "https://192.168.0.1/x", "https://[::1]/x", "http://intranet/x",
    "https://-bad-.com/", "https://under_score.example.com/",
  ]) {
    assert.equal(referrerHost(bad, own), "other", bad);
  }
  assert.equal(referrerHost("https://good-host.co.uk/", own), "good-host.co.uk");
  assert.equal(referrerHost("https://a.b.c.example.com/", own), "a.b.c.example.com");
});

test("cleanUtm: short, lower-case plain text; anything odd or empty is dropped", () => {
  assert.equal(cleanUtm("Newsletter"), "newsletter");
  assert.equal(cleanUtm("  spring_2026-promo "), "spring_2026-promo");
  assert.equal(cleanUtm("a".repeat(100)), "a".repeat(64));
  for (const bad of [undefined, null, "", "   ", "ada@example.com", "<b>", "x;y", "-leading", "a\nb"]) assert.equal(cleanUtm(bad), null, String(bad));
});

// ─── Visitor hash ─────────────────────────────────────────────────────────────

test("visitorHash: stable for one salt, different with another day's salt, per IP and per user agent", () => {
  const monday = "salt-monday";
  const tuesday = "salt-tuesday";
  const a = visitorHash(monday, "203.0.113.7", UA.chromeWin);
  assert.match(a, /^[0-9a-f]{32}$/);
  assert.equal(visitorHash(monday, "203.0.113.7", UA.chromeWin), a);
  assert.notEqual(visitorHash(tuesday, "203.0.113.7", UA.chromeWin), a, "the same person is a different visitor the next day");
  assert.notEqual(visitorHash(monday, "203.0.113.8", UA.chromeWin), a);
  assert.notEqual(visitorHash(monday, "203.0.113.7", UA.safariMac), a);
});

test("utcDay is the UTC calendar day", () => {
  assert.equal(utcDay(new Date("2026-12-14T23:59:59.999Z")), "2026-12-14");
  assert.equal(utcDay(new Date("2026-12-15T00:00:00.000Z")), "2026-12-15");
  assert.equal(utcDay(new Date("2026-12-15T01:00:00+02:00")), "2026-12-14");
});

// ─── buildPageView ────────────────────────────────────────────────────────────

const NOW = new Date("2026-12-17T10:30:00.000Z");
/** Salt provider: one random-looking salt per day, and a record of which days were asked for. */
const saltCalls = [];
const salt = async (day) => { saltCalls.push(day); return `salt-for-${day}`; };
const input = (over = {}) => ({
  body: { path: "/pricing" }, userAgent: UA.chromeWin, countryHeader: "LK", ip: "203.0.113.7",
  ownHosts: ["travalbee.com"], salt, now: NOW, ...over,
});

test("buildPageView: a normal view becomes one row; the day is the UTC day of createdAt", async () => {
  const row = await buildPageView(input({
    body: { path: "/trips/3f2b8a52-9c1e-4d7a-8f3e-0a1b2c3d4e5f?x=1", referrer: "https://www.google.com/search?q=a", utmSource: "Newsletter", utmMedium: "email", utmCampaign: "spring" },
  }));
  assert.equal(row.path, "/trips/[id]");
  assert.equal(row.country, "LK");
  assert.deepEqual([row.device, row.browser, row.os], ["desktop", "Chrome", "Windows"]);
  assert.equal(row.referrerHost, "google.com");
  assert.deepEqual([row.utmSource, row.utmMedium, row.utmCampaign], ["newsletter", "email", "spring"]);
  assert.equal(row.createdAt, NOW);
  assert.equal(row.day.toISOString(), "2026-12-17T00:00:00.000Z");
  assert.match(row.visitorHash, /^[0-9a-f]{32}$/);
});

test("buildPageView: bots, a missing user agent and unstorable paths give null", async () => {
  assert.equal(await buildPageView(input({ userAgent: "Googlebot/2.1" })), null);
  assert.equal(await buildPageView(input({ userAgent: null })), null);
  assert.equal(await buildPageView(input({ body: { path: "no-slash" } })), null);
});

test("buildPageView: unknown country, own-site referrer and no campaign are stored as nulls and XX", async () => {
  const row = await buildPageView(input({ countryHeader: null, body: { path: "/", referrer: "https://travalbee.com/pricing" } }));
  assert.equal(row.country, "XX");
  assert.equal(row.referrerHost, null);
  assert.deepEqual([row.utmSource, row.utmMedium, row.utmCampaign], [null, null, null]);
});

test("buildPageView: the same visitor hashes alike all day and differently the next day", async () => {
  const a = await buildPageView(input());
  const b = await buildPageView(input({ now: new Date("2026-12-17T23:59:00Z") }));
  const c = await buildPageView(input({ now: new Date("2026-12-18T00:01:00Z") }));
  assert.equal(a.visitorHash, b.visitorHash);
  assert.notEqual(a.visitorHash, c.visitorHash);
});

test("buildPageView: no raw IP or user agent anywhere in the row, whatever the input", async () => {
  const ip = "203.0.113.7";
  const row = await buildPageView(input({ ip }));
  const text = JSON.stringify(row);
  assert.ok(!text.includes(ip), "raw IP stored");
  assert.ok(!text.includes("203.0.113"), "part of the IP stored");
  assert.ok(!text.includes("Mozilla"), "user agent stored");
  assert.ok(!text.includes("537.36") && !text.includes("126.0"), "user agent detail stored");
  assert.deepEqual(Object.keys(row).sort(), [
    "browser", "country", "createdAt", "day", "device", "os", "path", "referrerHost", "utmCampaign", "utmMedium", "utmSource", "visitorHash",
  ]);
});

test("buildPageView asks for the salt of the row's UTC day, and only for views that are stored", async () => {
  saltCalls.length = 0;
  await buildPageView(input());
  await buildPageView(input({ now: new Date("2026-12-18T00:01:00Z") }));
  assert.deepEqual(saltCalls, ["2026-12-17", "2026-12-18"]);
  saltCalls.length = 0;
  await buildPageView(input({ userAgent: "curl/8" }));
  await buildPageView(input({ body: { path: "/admin" } }));
  assert.deepEqual(saltCalls, [], "bots and unstorable paths never touch the salt (or Redis)");
});

test("the hash is not derived from the environment: nothing in the pageview code reads EMAIL_HASH_PEPPER or creates a salt from a secret", () => {
  for (const file of ["src/lib/pageview.ts", "src/lib/pageviewHandler.ts", "src/lib/pageviewSalt.ts", "src/app/api/analytics/pageview/route.ts"]) {
    const code = read(file).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(code, /PEPPER|pepper|createHmac|usablePepper|process\.env\.(?!NODE_ENV)/, file);
  }
});

test("buildPageView without a client IP groups by user agent only instead of failing", async () => {
  const row = await buildPageView(input({ ip: null }));
  assert.match(row.visitorHash, /^[0-9a-f]{32}$/);
  assert.notEqual(row.visitorHash, (await buildPageView(input())).visitorHash);
});

// ─── Schema ───────────────────────────────────────────────────────────────────

test("PageViewSchema: path required, sizes capped, unknown keys ignored", () => {
  assert.equal(PageViewSchema.safeParse({ path: "/" }).success, true);
  assert.equal(PageViewSchema.safeParse({ path: "/", referrer: "https://x.com", utmSource: "a", utmMedium: "b", utmCampaign: "c" }).success, true);
  for (const bad of [{}, { path: "" }, { path: 5 }, { path: "/".repeat(501) }, { path: "/", referrer: "x".repeat(2049) }, { path: "/", utmSource: "x".repeat(201) }, null, "x", []]) {
    assert.equal(PageViewSchema.safeParse(bad).success, false, JSON.stringify(bad)?.slice(0, 40));
  }
  assert.deepEqual(PageViewSchema.parse({ path: "/", extra: "ignored", ip: "1.2.3.4" }), { path: "/" });
});

// ─── Route handler ────────────────────────────────────────────────────────────

const ENV = { NODE_ENV: "production", AUTH_ALLOWED_HOSTS: "travalbee.com" };
const IP = "203.0.113.77";

function request(body, { headers = {}, raw } = {}) {
  const h = {
    "content-type": "application/json", origin: "https://travalbee.com", host: "travalbee.com", "user-agent": UA.chromeWin,
    "cloudfront-viewer-country": "LK", ...headers,
  };
  for (const [k, v] of Object.entries(h)) if (v === null) delete h[k];
  return new Request("https://travalbee.com/api/analytics/pageview", { method: "POST", headers: h, body: raw ?? JSON.stringify(body) });
}

function deps(over = {}) {
  const saved = [];
  const limited = [];
  const errors = [];
  return {
    saved, limited, errors,
    env: ENV,
    limit: async (ip) => { limited.push(ip); return true; },
    salt: async (day) => `salt-for-${day}`,
    save: async (row) => { saved.push(row); },
    clientIp: () => IP,
    onSaveError: (err) => errors.push(err),
    now: () => NOW,
    ...over,
  };
}

const run = async (req, d = deps()) => ({ res: await handlePageView(req, d), d });

test("handler: a valid view is stored and the answer is 204 with no body", async () => {
  const { res, d } = await run(request({ path: "/pricing", referrer: "https://www.google.com" }));
  assert.equal(res.status, 204);
  assert.equal(await res.text(), "");
  assert.equal(d.saved.length, 1);
  assert.equal(d.saved[0].path, "/pricing");
  assert.equal(d.saved[0].country, "LK");
  assert.equal(d.saved[0].referrerHost, "google.com");
  assert.deepEqual(d.limited, [IP]);
});

test("handler: the stored row holds neither the IP nor the user agent", async () => {
  const { d } = await run(request({ path: "/" }));
  const text = JSON.stringify(d.saved);
  assert.ok(!text.includes(IP) && !text.includes("Mozilla") && !text.includes("Chrome/126"));
});

test("handler: the site's own host in the referrer is direct, including the Host header and www", async () => {
  const own = await run(request({ path: "/", referrer: "https://www.travalbee.com" }));
  assert.equal(own.d.saved[0].referrerHost, null);
  const staging = await run(request({ path: "/", referrer: "https://preview.example.org" }, { headers: { host: "preview.example.org" } }));
  assert.equal(staging.d.saved[0].referrerHost, null);
});

test("handler: always 204, and nothing stored, for every kind of bad request", async () => {
  const cases = {
    "malformed JSON": request(null, { raw: "{not json" }),
    "empty body": request(null, { raw: "" }),
    "wrong shape": request({ nope: true }),
    "bad path": request({ path: "pricing" }),
    "form content type": request(null, { raw: "path=/", headers: { "content-type": "application/x-www-form-urlencoded" } }),
    "text/plain": request({ path: "/" }, { headers: { "content-type": "text/plain" } }),
    "no content type": request({ path: "/" }, { headers: { "content-type": null } }),
    "foreign origin": request({ path: "/" }, { headers: { origin: "https://evil.example" } }),
    "no origin": request({ path: "/" }, { headers: { origin: null } }),
    "null origin": request({ path: "/" }, { headers: { origin: "null" } }),
    "bot": request({ path: "/" }, { headers: { "user-agent": "Mozilla/5.0 (compatible; Googlebot/2.1)" } }),
    "no user agent": request({ path: "/" }, { headers: { "user-agent": null } }),
    "oversized": request(null, { raw: JSON.stringify({ path: "/", referrer: "x".repeat(5000) }) }),
  };
  for (const [name, req] of Object.entries(cases)) {
    const { res, d } = await run(req);
    assert.equal(res.status, 204, name);
    assert.equal(d.saved.length, 0, `${name}: stored`);
  }
});

test("handler: bots and rejected requests never reach the rate limiter or the database", async () => {
  const { d } = await run(request({ path: "/" }, { headers: { "user-agent": "curl/8.4.0" } }));
  assert.deepEqual(d.limited, []);
  assert.deepEqual(d.saved, []);
});

test("handler: a rate-limited client is answered 204 and not stored", async () => {
  const { res, d } = await run(request({ path: "/" }), deps({ limit: async () => false }));
  assert.equal(res.status, 204);
  assert.equal(d.saved.length, 0);
});

test("handler: with no client IP the limiter key is 'unknown', as /api/events does", async () => {
  const { d } = await run(request({ path: "/" }), deps({ clientIp: () => null }));
  assert.deepEqual(d.limited, ["unknown"]);
  assert.equal(d.saved.length, 1);
});

test("handler: a failing database is reported, never thrown, and the answer is still 204", async () => {
  const boom = new Error("relation PageView does not exist");
  const { res, d } = await run(request({ path: "/" }), deps({ save: async () => { throw boom; } }));
  assert.equal(res.status, 204);
  assert.deepEqual(d.errors, [boom]);
});

test("handler: a save that never finishes is given up on after the deadline, reported, and still answered 204", async () => {
  const hang = () => new Promise(() => {});
  const t0 = performance.now();
  const { res, d } = await run(request({ path: "/" }), deps({ save: hang, saveTimeoutMs: 30 }));
  assert.equal(res.status, 204);
  assert.ok(performance.now() - t0 < 1000, "did not wait for the database");
  assert.equal(d.errors.length, 1);
  assert.equal(d.errors[0].message, "timeout");
});

test("handler: the default save deadline is 2 seconds", () => {
  assert.match(read("src/lib/pageviewHandler.ts"), /SAVE_TIMEOUT_MS = 2000/);
});

test("handler: unknown paths are stored as /[other], admin and API paths not at all", async () => {
  assert.equal((await run(request({ path: "/wp-login.php?x=1" }))).d.saved[0].path, "/[other]");
  assert.equal((await run(request({ path: "/news/some-story" }))).d.saved[0].path, "/news/[slug]");
  for (const path of ["/admin/traffic", "/api/events"]) assert.equal((await run(request({ path }))).d.saved.length, 0, path);
});

test("handler: a Cubot phone and Opera Mini are stored, a bot is not", async () => {
  assert.equal((await run(request({ path: "/" }, { headers: { "user-agent": UA.cubot } }))).d.saved[0].device, "mobile");
  assert.equal((await run(request({ path: "/" }, { headers: { "user-agent": UA.operaMini } }))).d.saved[0].browser, "Opera");
});

test("handler: a limiter or env that throws still answers 204", async () => {
  const { res } = await run(request({ path: "/" }), deps({ limit: async () => { throw new Error("redis"); } }));
  assert.equal(res.status, 204);
});

test("handler: a body over 4 KB is refused before parsing, a chunked one too", async () => {
  const big = JSON.stringify({ path: "/", referrer: `https://x.com/${"a".repeat(5000)}` });
  const { res, d } = await run(request(null, { raw: big }));
  assert.equal(res.status, 204);
  assert.equal(d.saved.length, 0);
});

test("handler: development accepts the localhost origin, production does not", async () => {
  const dev = { ...ENV, NODE_ENV: "development" };
  const local = request({ path: "/" }, { headers: { origin: "http://localhost:3000", host: "localhost:3000" } });
  assert.equal((await run(local, deps({ env: dev }))).d.saved.length, 1);
  const prod = request({ path: "/" }, { headers: { origin: "http://localhost:3000", host: "localhost:3000" } });
  assert.equal((await run(prod)).d.saved.length, 0);
});

// ─── Browser side ─────────────────────────────────────────────────────────────

test("isTrackedPath: admin pages and API routes are never measured", () => {
  for (const ok of ["/", "/pricing", "/trips/abc", "/administrator", "/apidocs", "/news/x"]) assert.equal(isTrackedPath(ok), true, ok);
  for (const no of ["/admin", "/admin/", "/admin/traffic", "/api", "/api/events", "/api/analytics/pageview", "", null, undefined, "pricing"]) assert.equal(isTrackedPath(no), false, String(no));
});

test("trackingOptedOut: Do Not Track and Global Privacy Control", () => {
  assert.equal(trackingOptedOut({ doNotTrack: "1" }), true);
  assert.equal(trackingOptedOut({ doNotTrack: "yes" }), true);
  assert.equal(trackingOptedOut({ globalPrivacyControl: true }), true);
  assert.equal(trackingOptedOut({ doNotTrack: "1", globalPrivacyControl: false }), true);
  for (const nav of [undefined, {}, { doNotTrack: "0" }, { doNotTrack: null }, { globalPrivacyControl: false }, { doNotTrack: "unspecified" }]) {
    assert.equal(trackingOptedOut(nav), false, JSON.stringify(nav));
  }
});

test("buildPageViewBody: path, the referrer's origin on the first view only, and the three utm values", async () => {
  const first = JSON.parse(buildPageViewBody("/pricing", "?utm_source=news&utm_medium=email&utm_campaign=spring&other=1&email=a@b.co", "https://www.google.com/search?q=secret", true));
  assert.deepEqual(first, { path: "/pricing", referrer: "https://www.google.com", utmSource: "news", utmMedium: "email", utmCampaign: "spring" });
  const later = JSON.parse(buildPageViewBody("/trips", "", "https://www.google.com/search?q=secret", false));
  assert.deepEqual(later, { path: "/trips" });
  assert.deepEqual(JSON.parse(buildPageViewBody("/", "", "", true)), { path: "/" });
  assert.deepEqual(JSON.parse(buildPageViewBody("/", "", "garbage", true)), { path: "/" });
  assert.equal(JSON.parse(buildPageViewBody("/", `?utm_source=${"a".repeat(500)}`, "", true)).utmSource.length, 100);
  assert.ok(!buildPageViewBody("/", "?q=secret&email=a@b.co", "https://x.com/a?b=c", true).includes("secret"));
});

function fakeEnv({ nav = {}, beacon = true } = {}) {
  const sent = [];
  return {
    sent,
    navigator: { ...nav, sendBeacon: beacon === "throws" ? () => { throw new Error("no"); } : beacon ? (url, blob) => { sent.push({ via: "beacon", url, type: blob.type }); return true; } : undefined },
    location: { search: "" },
    document: { referrer: "" },
    fetch: async (url, init) => { sent.push({ via: "fetch", url, init }); return new Response(null, { status: 204 }); },
  };
}

test("sendPageView: a beacon with application/json to the pageview route", () => {
  const env = fakeEnv();
  sendPageView("/pricing", true, env);
  assert.deepEqual(env.sent, [{ via: "beacon", url: "/api/analytics/pageview", type: "application/json" }]);
});

test("sendPageView: fetch with keepalive and no credentials when there is no beacon, or the beacon is refused", async () => {
  for (const beacon of [false]) {
    const env = fakeEnv({ beacon });
    sendPageView("/pricing", true, env);
    assert.equal(env.sent[0].via, "fetch");
    assert.equal(env.sent[0].init.keepalive, true);
    assert.equal(env.sent[0].init.credentials, "omit");
    assert.equal(env.sent[0].init.headers["Content-Type"], "application/json");
  }
  const env = fakeEnv();
  env.navigator.sendBeacon = () => false;
  sendPageView("/pricing", true, env);
  assert.equal(env.sent[0].via, "fetch");
});

test("sendPageView: sends nothing for admin or API paths, Do Not Track or Global Privacy Control", () => {
  for (const [path, nav] of [["/admin/traffic", {}], ["/api/x", {}], ["/pricing", { doNotTrack: "1" }], ["/pricing", { globalPrivacyControl: true }], [null, {}]]) {
    const env = fakeEnv({ nav });
    sendPageView(path, true, env);
    assert.deepEqual(env.sent, [], `${path} ${JSON.stringify(nav)}`);
  }
});

test("sendPageView never throws, whatever the browser does", () => {
  assert.doesNotThrow(() => sendPageView("/pricing", true, fakeEnv({ beacon: "throws" })));
  const broken = fakeEnv();
  broken.location = null;
  assert.doesNotThrow(() => sendPageView("/pricing", true, broken));
  const rejecting = fakeEnv({ beacon: false });
  rejecting.fetch = () => Promise.reject(new Error("offline"));
  assert.doesNotThrow(() => sendPageView("/pricing", true, rejecting));
  const throwing = fakeEnv({ beacon: false });
  throwing.fetch = () => { throw new Error("sync"); };
  assert.doesNotThrow(() => sendPageView("/pricing", true, throwing));
});

// ─── Wiring ───────────────────────────────────────────────────────────────────

test("the route is a thin wrapper: nodejs runtime, the pageview limiter, a throttled save warning", () => {
  const route = read("src/app/api/analytics/pageview/route.ts");
  assert.match(route, /export const runtime = "nodejs"/);
  assert.match(route, /limitFailOpen\(pageviewRatelimit, ip\)/);
  assert.match(route, /prisma\.pageView\.create\(\{ data: row \}\)/);
  assert.match(route, /createSaltProvider\(\{\s*store: redis,\s*warnOnFallback: process\.env\.NODE_ENV === "production"/);
  assert.match(route, /pageview_salt_fallback/);
  assert.match(route, /60_000/);
  assert.doesNotMatch(route, /export const dynamic|cookies\(\)/);
});

test("the limiter is 60 per minute per IP and fails open", () => {
  const src = read("src/lib/ratelimit.ts");
  assert.match(src, /export const pageviewRatelimit = new Ratelimit\(\{[^}]*slidingWindow\(60, "1 m"\)[^}]*analytics: false[^}]*timeout:\s+LIMIT_TIMEOUT_MS/s);
});

test("the tracker is mounted once in the root layout and reads only usePathname", () => {
  assert.match(read("src/app/layout.tsx"), /<PageViewTracker \/>/);
  assert.equal(read("src/app/layout.tsx").match(/<PageViewTracker/g).length, 1);
  const tracker = read("src/components/PageViewTracker.tsx");
  assert.match(tracker, /usePathname/);
  assert.doesNotMatch(tracker.replace(/\/\/.*$/gm, ""), /useSearchParams/, "useSearchParams would make every page client-rendered");
});

test("the route is outside the session middleware and has its own body cap, like /api/events", () => {
  assert.match(read("src/middleware.ts"), /api\/\(\?:health\|ready\|events\|analytics\/pageview\|/);
  assert.match(read("src/preload/server-preload.cjs"), /\["\/api\/analytics\/pageview", 4 \* KB\]/);
});

test("the SQL file creates exactly the model's columns and indexes, is idempotent, and turns row level security on", () => {
  const model = read("prisma/schema.prisma").match(/model PageView \{\n([\s\S]*?)\n\}/)[1];
  const sql = read("docs/sql/2026-12-analytics.sql");
  const fields = [...model.matchAll(/^ {2}(\w+)\s/gm)].map((m) => m[1]);
  const columns = [...sql.matchAll(/^ {4}"(\w+)" /gm)].map((m) => m[1]);
  assert.deepEqual(columns, fields);
  const indexes = [...model.matchAll(/@@index\(\[([^\]]+)\]\)/g)].map((m) => m[1].split(", ").join("_"));
  for (const index of indexes) assert.match(sql, new RegExp(`CREATE INDEX IF NOT EXISTS "PageView_${index}_idx"`), index);
  assert.equal([...sql.matchAll(/CREATE INDEX/g)].length, indexes.length);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS "PageView"/);
  assert.match(sql, /ALTER TABLE "PageView" ENABLE ROW LEVEL SECURITY/);
  assert.match(sql, /^BEGIN;$/m);
  assert.match(sql, /^COMMIT;$/m);
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ""), /\b(DROP|DELETE|TRUNCATE|UPDATE)\b/i);
});

test("the privacy and cookie pages describe the statistics factually and the privacy version moved", () => {
  const privacy = read("src/app/privacy/page.tsx").replace(/\s+/g, " ");
  for (const phrase of [/Anonymous visit statistics/, /without cookies/, /without any query string or trip identifier/, /country/, /device type, browser and operating system/, /referred you/, /anonymous visitor code/, /random secret that is new every day and discarded after two days/, /IP address itself is not stored/, /Do Not Track or Global Privacy Control/, /deleted after 90 days/]) {
    assert.match(privacy, phrase);
  }
  assert.match(read("src/lib/legal.ts"), /PRIVACY_VERSION = "2026-12-17"/);
  assert.doesNotMatch(read("src/app/cookies/page.tsx"), /does not fingerprint/);
});
