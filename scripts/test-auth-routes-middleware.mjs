// src/middleware.ts: the session-refresh decision (src/lib/auth/middlewareLogic.ts), the matcher, and
// the middleware function end to end with a stubbed fetch. No network.
// Run: node --test scripts/test-auth-routes-middleware.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire, register } from "node:module";
import { exportJWK } from "jose";
import { NextRequest } from "next/server.js";
import { decideMiddleware, MAX_BODY_BYTES } from "../src/lib/auth/middlewareLogic.ts";
import { PROD_ENV, keys, makeToken, keyResolver } from "./auth-test-helpers.mjs";
import { handleSession } from "../src/lib/auth/handlers/session.ts";
import { handleSignOut } from "../src/lib/auth/handlers/signOut.ts";
import { logger, fakeCognito, get, post, realVerify, json, SUB } from "./test-auth-routes-helpers.mjs";

// src/middleware.ts imports "next/server" without an extension, which Node's ESM resolver rejects
// (webpack accepts it). This hook adds the extension so the real file can be loaded here.
register("data:text/javascript," + encodeURIComponent(
  'export async function resolve(s, c, next) { return next(s === "next/server" ? "next/server.js" : s, c); }',
));
const { middleware, config } = await import("../src/middleware.ts");

const require = createRequire(import.meta.url);
const { pathToRegexp } = require("next/dist/compiled/path-to-regexp");

const ID = "__Host-tb-id";
const RT = "__Host-tb-rt";
const refreshFetch = (idToken, status = 200, type) => {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(status === 200 ? { AuthenticationResult: { IdToken: idToken, AccessToken: "a", ExpiresIn: 3600 } } : { __type: type ?? "NotAuthorizedException", message: "x" }), { status });
  };
  fn.calls = calls;
  return fn;
};
const noFetch = async () => { throw new Error("unexpected network call"); };
const decide = (over) => decideMiddleware({ contentLength: null, cookieHeader: null, fetch: noFetch, env: PROD_ENV, keyResolver, log: logger(), ...over });

// ─── decision ─────────────────────────────────────────────────────────────────

test("decision: a declared body over 1 MB is 413 and nothing else runs", async () => {
  assert.equal(MAX_BODY_BYTES, 1024 * 1024);
  const cookieHeader = `${ID}=${await makeToken({ expIn: -60 })}; ${RT}=r`;
  assert.deepEqual(await decide({ contentLength: String(MAX_BODY_BYTES + 1), cookieHeader }), { action: "reject", status: 413 });
  for (const ok of [String(MAX_BODY_BYTES), "0", "", null, "abc"]) assert.equal((await decide({ contentLength: ok })).action, "next", String(ok));
});

test("decision: a guest (no cookies) and a valid ID token change nothing and make no network call", async () => {
  assert.deepEqual(await decide({}), { action: "next", setCookies: [] });
  const valid = await decide({ cookieHeader: `${ID}=${await makeToken()}; ${RT}=r; theme=dark` });
  assert.deepEqual(valid, { action: "next", setCookies: [] });
  assert.equal("requestCookieHeader" in valid, false);
});

test("decision: an expired ID token with a refresh cookie is refreshed: new ID cookie out, rewritten Cookie header in, other cookies kept", async () => {
  const fresh = await makeToken();
  const f = refreshFetch(fresh);
  const out = await decide({ fetch: f, cookieHeader: `theme=dark; ${ID}=${await makeToken({ expIn: -60 })}; ${RT}=refresh-1` });
  assert.equal(out.action, "next");
  assert.equal(out.setCookies.length, 1);
  assert.ok(out.setCookies[0].startsWith(`${ID}=${fresh};`) && /HttpOnly/.test(out.setCookies[0]) && /Secure/.test(out.setCookies[0]));
  assert.equal(out.requestCookieHeader, `theme=dark; ${ID}=${fresh}; ${RT}=refresh-1`);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].url, /cognito-idp\.us-east-2\.amazonaws\.com/);
});

test("decision: a refresh Cognito definitively rejects clears the session cookies and drops them from the request", async () => {
  const f = refreshFetch(null, 400, "NotAuthorizedException");
  const out = await decide({ fetch: f, cookieHeader: `${ID}=${await makeToken({ expIn: -60 })}; ${RT}=revoked; theme=dark` });
  assert.deepEqual(out.setCookies.map((c) => c.split("=")[0]).sort(), [ID, RT]);
  assert.ok(out.setCookies.every((c) => /Max-Age=0/.test(c)));
  assert.equal(out.requestCookieHeader, "theme=dark");
  const only = await decide({ fetch: f, cookieHeader: `${ID}=${await makeToken({ expIn: -60 })}; ${RT}=revoked` });
  assert.equal(only.requestCookieHeader, "", "empty string means: drop the Cookie header");
});

test("decision: a Cognito outage or a forged token never signs anyone out by accident or calls Cognito", async () => {
  const blip = await decide({ fetch: refreshFetch(null, 500, "InternalErrorException"), cookieHeader: `${ID}=${await makeToken({ expIn: -60 })}; ${RT}=r` });
  assert.deepEqual(blip, { action: "next", setCookies: [] }, "cookies left alone");
  const f = refreshFetch(await makeToken());
  const forged = await decide({ fetch: f, cookieHeader: `${ID}=junk.token.here; ${RT}=r` });
  assert.equal(f.calls.length, 0, "an invalid token is never sent to Cognito");
  assert.equal(forged.setCookies.length, 2, "and the dead session is cleared");
});

test("decision: an unexpected exception in the session layer is swallowed (page still renders as a guest) and logged", async () => {
  const log = logger();
  const boom = new Proxy({}, { get() { throw new Error("env exploded"); } });
  assert.deepEqual(await decide({ env: boom, log, cookieHeader: `${ID}=x` }), { action: "next", setCookies: [] });
  assert.equal(log.calls[0].name, "auth_middleware_failed");
});

// ─── session and sign-out behind the middleware ───────────────────────────────

const expiredWithRefresh = async () => `${ID}=${await makeToken({ expIn: -60 })}; ${RT}=refresh-1`;

test("session: an expired ID cookie + valid refresh cookie ends up signed in once the middleware has refreshed it (and not without it)", async () => {
  const cookieHeader = await expiredWithRefresh();
  const deps = { env: PROD_ENV, log: logger(), verifyIdToken: realVerify() };
  const asRequested = await handleSession(get("/api/auth/session", { headers: { cookie: cookieHeader } }), deps);
  assert.deepEqual(await json(asRequested), { userId: null }, "without the refresh the route cannot see a session");

  const fresh = await makeToken({ claims: { email: "ada@example.com" } });
  const decision = await decide({ pathname: "/api/auth/session", cookieHeader, fetch: refreshFetch(fresh) });
  assert.equal(decision.setCookies.length, 1, "the new ID cookie reaches the browser");
  assert.ok(decision.setCookies[0].startsWith(`${ID}=${fresh};`));
  const res = await handleSession(get("/api/auth/session", { headers: { cookie: decision.requestCookieHeader } }), deps);
  assert.deepEqual(await json(res), { userId: SUB, email: "ada@example.com", provider: "password" });
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.match(res.headers.get("cache-control"), /private/);
  assert.equal(res.headers.get("set-cookie"), null, "the route sets none itself; the middleware's Set-Cookie is the only one");
});

test("sign-out everywhere: an expired ID cookie works after the middleware refresh, and no competing Set-Cookie comes from the middleware", async () => {
  const fresh = await makeToken();
  const decision = await decide({ pathname: "/api/auth/sign-out", cookieHeader: await expiredWithRefresh(), fetch: refreshFetch(fresh) });
  assert.deepEqual(decision.setCookies, [], "sign-out clears the cookies itself; a second Set-Cookie for the ID cookie would race with that");
  assert.equal(decision.requestCookieHeader, `${ID}=${fresh}; ${RT}=refresh-1`, "but the handler still sees the fresh token");

  const admin = [];
  const revoked = [];
  const deps = {
    env: PROD_ENV, log: logger(), cognito: fakeCognito(), verifyIdToken: realVerify(),
    adminUserGlobalSignOut: async (u) => { admin.push(u); }, markRevoked: async (sub) => { revoked.push(sub); return true; },
  };
  const res = await handleSignOut(post("/api/auth/sign-out", { everywhere: true }, { headers: { cookie: decision.requestCookieHeader } }), deps);
  assert.equal(res.status, 200);
  assert.deepEqual(admin, [SUB]);
  assert.deepEqual(revoked, [SUB]);
  assert.ok(res.headers.getSetCookie().every((c) => /Max-Age=0/.test(c)), "only clearing cookies");

  // the same request without the middleware refresh cannot prove a session
  const stale = await handleSignOut(post("/api/auth/sign-out", { everywhere: true }, { headers: { cookie: await expiredWithRefresh() } }), deps);
  assert.equal(stale.status, 401);
});

test("password change: the refresh reaches the handler but sets no competing cookie", async () => {
  const fresh = await makeToken();
  const decision = await decide({ pathname: "/api/account/password", cookieHeader: await expiredWithRefresh(), fetch: refreshFetch(fresh) });
  assert.deepEqual(decision.setCookies, []);
  assert.equal(decision.requestCookieHeader, `${ID}=${fresh}; ${RT}=refresh-1`);
  assert.equal(runs("/api/account/password"), true);
  // other account routes keep the refreshed cookie
  const profile = await decide({ pathname: "/api/account/profile", cookieHeader: await expiredWithRefresh(), fetch: refreshFetch(fresh) });
  assert.equal(profile.setCookies.length, 1);
});

test("middleware(): /api/auth/session gets the refreshed Set-Cookie and the rewritten request Cookie header", async () => {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { ...PROD_ENV, NODE_ENV: "production" });
  const fresh = await makeToken();
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/.well-known/jwks.json")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ AuthenticationResult: { IdToken: fresh, AccessToken: "a", ExpiresIn: 3600 } }), { status: 200 });
  };
  try {
    const cookie = await expiredWithRefresh();
    const session = await middleware(new NextRequest("https://travalbee.com/api/auth/session", { headers: { cookie } }));
    assert.ok(session.headers.getSetCookie()[0].startsWith(`${ID}=${fresh};`));
    assert.equal(session.headers.get("x-middleware-request-cookie"), `${ID}=${fresh}; ${RT}=refresh-1`);
    const out = await middleware(new NextRequest("https://travalbee.com/api/auth/sign-out", { method: "POST", headers: { cookie } }));
    assert.deepEqual(out.headers.getSetCookie(), []);
    assert.equal(out.headers.get("x-middleware-request-cookie"), `${ID}=${fresh}; ${RT}=refresh-1`);
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

// ─── matcher ──────────────────────────────────────────────────────────────────

const matchers = config.matcher.map((m) => pathToRegexp(m));
const runs = (path) => matchers.some((re) => re.test(path));

test("matcher: ONLY /api/auth/session and /api/auth/sign-out run through middleware (they must see a refreshed ID token)", () => {
  assert.deepEqual(
    ["session", "sign-out", "sign-up", "confirm", "resend-code", "sign-in", "forgot-password", "reset-password", "google/start", "callback"].filter((r) => runs(`/api/auth/${r}`)),
    ["session", "sign-out"],
  );
});

test("matcher: pages and session-bearing API routes run through middleware", () => {
  for (const path of ["/api/auth/session", "/api/auth/sign-out", "/", "/trips", "/trips/abc", "/pricing", "/itinerary", "/admin/metrics", "/api/trips", "/api/trips/abc", "/api/itinerary-stream", "/api/account/delete", "/api/user/profile", "/api/stripe/checkout", "/privacy", "/newsletter"]) {
    assert.equal(runs(path), true, path);
  }
});

test("matcher: auth routes, /news, static assets, probes, proxies and webhooks are excluded", () => {
  const skipped = [
    "/api/auth", "/api/auth/", "/api/auth/sign-up", "/api/auth/confirm", "/api/auth/resend-code", "/api/auth/sign-in",
    "/api/auth/forgot-password", "/api/auth/reset-password", "/api/auth/google/start", "/api/auth/callback",
    "/api/auth/session/x", "/api/auth/sign-out/x", "/api/auth/sessions",
    "/news", "/news/", "/news/some-story", "/news/a/b",
    "/sitemap.xml", "/robots.txt", "/sw.js", "/manifest.webmanifest",
    "/_next/static/chunks/app.js", "/_next/image", "/_next/data/x.json",
    "/logo.png", "/hero.webp", "/img/a.jpg", "/favicon.ico", "/fonts/x.woff2", "/swe-worker-5c72df51bb1f6ee0.js",
    "/api/health", "/api/ready", "/api/events", "/api/analytics/pageview", "/api/support", "/api/photo", "/api/staticmap",
    "/api/stripe/webhook", "/api/webhooks/anything", "/api/cron/cleanup",
  ];
  for (const path of skipped) assert.equal(runs(path), false, path);
});

// ─── middleware(), end to end ─────────────────────────────────────────────────

test("middleware(): 413, guest passthrough, and a refresh that sets cookies and forwards the new Cookie header", async () => {
  const saved = { ...process.env };
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { ...PROD_ENV, NODE_ENV: "production" });
  const fresh = await makeToken();
  const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.endsWith("/.well-known/jwks.json")) return new Response(JSON.stringify({ keys: [jwk] }), { headers: { "content-type": "application/json" } });
    if (u.includes("cognito-idp")) return new Response(JSON.stringify({ AuthenticationResult: { IdToken: fresh, AccessToken: "a", ExpiresIn: 3600 } }), { status: 200 });
    throw new Error(`unexpected fetch ${u}`);
  };
  try {
    const big = await middleware(new NextRequest("https://travalbee.com/api/trips", { method: "POST", headers: { "content-length": String(MAX_BODY_BYTES + 1) } }));
    assert.equal(big.status, 413);

    const guest = await middleware(new NextRequest("https://travalbee.com/trips"));
    assert.equal(guest.headers.get("x-middleware-next"), "1");
    assert.equal(guest.headers.get("set-cookie"), null);

    const expired = await makeToken({ expIn: -60 });
    const res = await middleware(new NextRequest("https://travalbee.com/trips", { headers: { cookie: `${ID}=${expired}; ${RT}=refresh-1` } }));
    assert.equal(res.headers.get("x-middleware-next"), "1");
    const cookies = res.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.ok(cookies[0].startsWith(`${ID}=${fresh};`));
    assert.equal(res.headers.get("x-middleware-request-cookie"), `${ID}=${fresh}; ${RT}=refresh-1`, "Server Components see the new token");
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
