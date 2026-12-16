// Cookie builders, CSRF origin check, returnTo sanitiser, OAuth state/PKCE (src/lib/auth/*).
// Run: node --test scripts/test-auth-cookies-csrf.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { cookieNames, allowedHosts } from "../src/lib/auth/config.ts";
import {
  idTokenCookie, refreshTokenCookie, sessionCookies, oauthCookie, clearCookie, clearSessionCookies, clearOauthCookie,
  parseCookieHeader, rewriteCookieHeader, SESSION_MAX_AGE_S,
} from "../src/lib/auth/cookies.ts";
import { assertSameOriginJson, checkSameOriginJson, CsrfError, sanitizeReturnTo, allowedRequestHost, allowedRequestOrigin } from "../src/lib/auth/csrf.ts";
import {
  createOAuthState, pkceChallenge, serializeOAuthPayload, parseOAuthPayload, stateMatches, randomBase64Url,
} from "../src/lib/auth/oauthState.ts";
import { PROD_ENV, DEV_ENV } from "./auth-test-helpers.mjs";

// ─── cookies ──────────────────────────────────────────────────────────────────
const attrs = (c) => c.split("; ").slice(1);

test("cookie names: strict (__Host-) is the default; only NODE_ENV development or test relaxes it", () => {
  const strict = { id: "__Host-tb-id", refresh: "__Host-tb-rt", oauth: "__Host-tb-oauth" };
  const relaxed = { id: "tb-id", refresh: "tb-rt", oauth: "tb-oauth" };
  assert.deepEqual(cookieNames(PROD_ENV), strict);
  assert.deepEqual(cookieNames(DEV_ENV), relaxed);
  assert.deepEqual(cookieNames({ NODE_ENV: "test" }), relaxed);
  for (const nodeEnv of [undefined, "", "production", "staging", "prod", "Development", "DEVELOPMENT"]) {
    assert.deepEqual(cookieNames({ NODE_ENV: nodeEnv }), strict, String(nodeEnv));
  }
  assert.deepEqual(cookieNames({}), strict, "unset NODE_ENV stays strict");
});

test("strict is the default for Secure and the origin allow-list too (unset or misspelled NODE_ENV)", () => {
  for (const nodeEnv of [undefined, "staging", "Development"]) {
    const env = { ...PROD_ENV, NODE_ENV: nodeEnv };
    assert.ok(idTokenCookie("a.b.c", env).includes("; Secure"), String(nodeEnv));
    assert.ok(!allowedHosts(env).includes("localhost:3000"), String(nodeEnv));
    assert.equal(checkSameOriginJson(req({ ...json, origin: "http://localhost:3000" }), env).ok, false);
  }
});

test("an empty AUTH_ALLOWED_HOSTS in strict mode fails closed and says so in the log", () => {
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    const env = { NODE_ENV: "production" };
    assert.deepEqual(allowedHosts(env), []);
    assert.equal(checkSameOriginJson(req({ ...json, origin: "https://travalbee.com" }), env).ok, false);
  } finally { console.log = original; }
  assert.ok(lines.some((l) => l.includes("auth_allowed_hosts_empty")), "logged");
});

test("production session cookies: HttpOnly, Secure, SameSite=Lax, Path=/, 30 days, host-only", () => {
  const [id, rt] = sessionCookies({ idToken: "aaa.bbb.ccc", refreshToken: "refresh-token_1" }, PROD_ENV);
  assert.ok(id.startsWith("__Host-tb-id=aaa.bbb.ccc;"));
  assert.ok(rt.startsWith("__Host-tb-rt=refresh-token_1;"));
  for (const c of [id, rt]) {
    assert.deepEqual(attrs(c), [`Max-Age=${30 * 24 * 3600}`, "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]);
    assert.ok(!/domain=/i.test(c), "host-only: no Domain attribute (required by __Host-)");
  }
  assert.equal(SESSION_MAX_AGE_S, 2592000);
});

test("non-production cookies are unprefixed and not Secure (Safari on http://localhost)", () => {
  const c = idTokenCookie("a.b.c", DEV_ENV);
  assert.ok(c.startsWith("tb-id=a.b.c;"));
  assert.ok(!c.includes("Secure"));
  assert.ok(c.includes("HttpOnly") && c.includes("SameSite=Lax") && c.includes("Path=/"));
  assert.ok(!refreshTokenCookie("x", DEV_ENV).includes("Secure"));
});

test("oauth cookie: __Host- name in strict mode, lives 10 minutes, Secure outside dev/test", () => {
  assert.ok(oauthCookie("abc", PROD_ENV).startsWith("__Host-tb-oauth=abc;"));
  assert.ok(oauthCookie("abc", DEV_ENV).startsWith("tb-oauth=abc;"));
  assert.deepEqual(attrs(oauthCookie("abc", PROD_ENV)), ["Max-Age=600", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]);
  assert.ok(!oauthCookie("abc", DEV_ENV).includes("Secure"));
});

test("clear cookies expire immediately with matching attributes", () => {
  const [id, rt] = clearSessionCookies(PROD_ENV);
  assert.ok(id.startsWith("__Host-tb-id=;") && rt.startsWith("__Host-tb-rt=;"));
  for (const c of [id, rt]) {
    assert.ok(c.includes("Max-Age=0") && c.includes("Path=/") && c.includes("Secure") && c.includes("HttpOnly"));
    assert.ok(c.includes("Expires=Thu, 01 Jan 1970"));
  }
  assert.ok(clearCookie("tb-oauth", DEV_ENV).startsWith("tb-oauth=;"));
  assert.ok(clearOauthCookie(PROD_ENV).startsWith("__Host-tb-oauth=;"));
});

test("cookie values that could break out of the header are refused", () => {
  for (const bad of ["a;b", "a b", "a\r\nSet-Cookie: x=y", 'a"b', "a,b", "a\\b"]) {
    assert.throws(() => idTokenCookie(bad, PROD_ENV), /Invalid cookie value/, JSON.stringify(bad));
  }
});

test("parseCookieHeader and rewriteCookieHeader", () => {
  assert.deepEqual(parseCookieHeader("a=1; b=2; a=3; junk; c=x=y"), { a: "1", b: "2", c: "x=y" });
  assert.deepEqual(parseCookieHeader(null), {});
  assert.equal(rewriteCookieHeader("theme=dark; tb-id=old; other=1", { "tb-id": "new" }), "theme=dark; tb-id=new; other=1");
  assert.equal(rewriteCookieHeader("theme=dark; tb-id=old; tb-rt=r", { "tb-id": null, "tb-rt": null }), "theme=dark");
  assert.equal(rewriteCookieHeader("theme=dark", { "tb-id": "new" }), "theme=dark; tb-id=new");
  assert.equal(rewriteCookieHeader(null, { "tb-id": null }), "");
  // every occurrence of a cleared cookie goes, not just the first
  assert.equal(rewriteCookieHeader("a=1; tb-id=old1; b=2; tb-id=old2; tb-rt=r; tb-id=old3", { "tb-id": null, "tb-rt": null }), "a=1; b=2");
  // duplicates of a replaced cookie collapse into one fresh value
  assert.equal(rewriteCookieHeader("tb-id=old1; b=2; tb-id=old2", { "tb-id": "new" }), "tb-id=new; b=2");
  // names that exist on Object.prototype are ordinary cookie names
  assert.equal(rewriteCookieHeader("toString=x; a=1", { "tb-id": "new" }), "toString=x; a=1; tb-id=new");
  assert.deepEqual(parseCookieHeader("constructor=1; a=2"), { constructor: "1", a: "2" });
});

// ─── csrf ─────────────────────────────────────────────────────────────────────
const req = (headers) => new Request("http://0.0.0.0:3000/api/auth/sign-in", { method: "POST", headers });
const json = { "content-type": "application/json" };

test("csrf: allowed origin + JSON passes (any HOSTNAME in req.url, charset suffix, case-insensitive)", () => {
  for (const origin of ["https://travalbee.com", "https://staging.travalbee.com", "https://TravalBee.com"]) {
    assert.doesNotThrow(() => assertSameOriginJson(req({ ...json, origin }), PROD_ENV), origin);
  }
  assert.doesNotThrow(() => assertSameOriginJson(req({ "content-type": "Application/JSON; charset=utf-8", origin: "https://travalbee.com" }), PROD_ENV));
  // req.url says 0.0.0.0 (ECS HOSTNAME) and must play no part
  assert.equal(new URL(req({}).url).hostname, "0.0.0.0");
});

test("csrf: missing Origin, 'null', unknown host, host-lookalikes are rejected with 403", () => {
  const cases = {
    missing: {},
    "null origin": { origin: "null" },
    "wrong host": { origin: "https://evil.com" },
    lookalike: { origin: "https://travalbee.com.evil.com" },
    prefix: { origin: "https://eviltravalbee.com" },
    "http in prod": { origin: "http://travalbee.com" },
    "other port": { origin: "https://travalbee.com:8443" },
    garbage: { origin: "not a url" },
    "localhost in prod": { origin: "http://localhost:3000" },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const r = checkSameOriginJson(req({ ...json, ...extra }), PROD_ENV);
    assert.deepEqual(r, { ok: false, status: 403, code: "BAD_ORIGIN" }, name);
    assert.throws(() => assertSameOriginJson(req({ ...json, ...extra }), PROD_ENV), (e) => e instanceof CsrfError && e.status === 403, name);
  }
});

test("csrf: wrong or missing Content-Type is 415", () => {
  for (const ct of [undefined, "text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "application/jsonp"]) {
    const headers = { origin: "https://travalbee.com", ...(ct ? { "content-type": ct } : {}) };
    assert.deepEqual(checkSameOriginJson(req(headers), PROD_ENV), { ok: false, status: 415, code: "BAD_CONTENT_TYPE" }, String(ct));
  }
});

test("csrf: localhost:3000 only outside production; empty allowlist in production rejects everything", () => {
  assert.equal(checkSameOriginJson(req({ ...json, origin: "http://localhost:3000" }), DEV_ENV).ok, true);
  assert.equal(checkSameOriginJson(req({ ...json, origin: "http://localhost:3001" }), DEV_ENV).ok, false);
  assert.deepEqual(allowedHosts({ NODE_ENV: "production" }), []);
  assert.equal(checkSameOriginJson(req({ ...json, origin: "https://travalbee.com" }), { NODE_ENV: "production" }).ok, false);
  assert.deepEqual(allowedHosts({ NODE_ENV: "production", AUTH_ALLOWED_HOSTS: " A.com , ,b.com " }), ["a.com", "b.com"]);
});

test("allowedRequestHost / allowedRequestOrigin use the Host header against the allowlist", () => {
  assert.equal(allowedRequestHost(new Headers({ host: "staging.travalbee.com" }), PROD_ENV), "staging.travalbee.com");
  assert.equal(allowedRequestHost(new Headers({ host: "0.0.0.0:3000" }), PROD_ENV), null);
  assert.equal(allowedRequestHost(new Headers({ host: "evil.com" }), PROD_ENV), null);
  assert.equal(allowedRequestOrigin(new Headers({ host: "travalbee.com" }), PROD_ENV), "https://travalbee.com");
  assert.equal(allowedRequestOrigin(new Headers({ host: "localhost:3000" }), DEV_ENV), "http://localhost:3000");
  assert.equal(allowedRequestOrigin(new Headers(), PROD_ENV), null);
});

test("sanitizeReturnTo: only same-origin relative paths", () => {
  const bad = ["//evil.com", "/\\evil.com", "https://x.com/", "http://x.com", "javascript:alert(1)", "/ok\r\nSet-Cookie: a=b", "/a\nb",
    "/a\tb", "/\t/evil.com", "", "evil.com", "ftp://x", "\\\\evil.com", "/a\\b", "/\u0000", " /x", "x/y", "/".padEnd(3000, "a")];
  for (const p of [...bad, "/..//evil.com", "/a/..//evil.com", "/%2e%2e//evil.com"]) assert.equal(sanitizeReturnTo(p), "/", JSON.stringify(p).slice(0, 40));
  for (const p of [null, undefined, 42, {}]) assert.equal(sanitizeReturnTo(p), "/");
  for (const p of ["/", "/trips", "/trips/abc-123", "/itinerary?id=1&x=%2F%2Fevil.com", "/plan#top", "/a/b/c?d=e"]) {
    assert.equal(sanitizeReturnTo(p), p, p);
  }
});

// ─── oauth state ──────────────────────────────────────────────────────────────
test("PKCE S256 matches the RFC 7636 appendix B vector", async () => {
  assert.equal(await pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"), "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("createOAuthState: fresh unguessable values, valid verifier, returnTo sanitised", async () => {
  const a = await createOAuthState("/trips");
  const b = await createOAuthState("//evil.com");
  assert.match(a.payload.verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.match(a.payload.state, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(a.payload.state, b.payload.state);
  assert.notEqual(a.payload.verifier, b.payload.verifier);
  assert.equal(a.payload.state === a.payload.verifier, false);
  assert.equal(a.payload.returnTo, "/trips");
  assert.equal(b.payload.returnTo, "/");
  assert.equal(a.payload.retried, false);
  assert.equal(a.codeChallenge, await pkceChallenge(a.payload.verifier));
  assert.match(randomBase64Url(16), /^[A-Za-z0-9_-]{22}$/);
});

test("oauth cookie payload round-trips and is cookie-safe", async () => {
  const { payload } = await createOAuthState("/trips?x=1");
  const value = serializeOAuthPayload({ ...payload, retried: true });
  assert.doesNotThrow(() => oauthCookie(value, PROD_ENV));
  assert.deepEqual(parseOAuthPayload(value), { ...payload, retried: true });
});

test("parseOAuthPayload rejects junk, wrong shapes, and re-sanitises returnTo", () => {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  for (const bad of [undefined, null, "", "!!!", "e30", enc({}), enc({ state: "a" }), enc({ state: "", verifier: "v" }), enc({ state: 1, verifier: "v" }), enc([]), "x".repeat(3000)]) {
    assert.equal(parseOAuthPayload(bad), null, String(bad).slice(0, 20));
  }
  assert.equal(parseOAuthPayload(enc({ state: "s", verifier: "v", returnTo: "//evil.com", retried: "yes" })).returnTo, "/");
  assert.equal(parseOAuthPayload(enc({ state: "s", verifier: "v", returnTo: "//evil.com", retried: "yes" })).retried, false);
});

test("stateMatches: exact match only", () => {
  assert.equal(stateMatches("abc123", "abc123"), true);
  for (const other of ["abc124", "abc12", "abc1234", "", null, undefined]) assert.equal(stateMatches("abc123", other), false);
});
