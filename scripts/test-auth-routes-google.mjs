// /api/auth/google/start and /api/auth/callback (src/lib/auth/handlers/*): state/PKCE cookie, returnTo
// hygiene, the one-shot "Already found an entry" retry, generic failures. Cognito's token endpoint is a fake.
// Run: node --test scripts/test-auth-routes-google.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleGoogleStart } from "../src/lib/auth/handlers/googleStart.ts";
import { handleCallback } from "../src/lib/auth/handlers/callback.ts";
import { parseOAuthPayload, pkceChallenge, serializeOAuthPayload } from "../src/lib/auth/oauthState.ts";
import { tamper } from "./auth-test-helpers.mjs";
import { PROD_ENV, DEV_ENV, SUB, get, setCookies, logger, makeToken, realVerify, profileSpy } from "./test-auth-routes-helpers.mjs";

const OAUTH = "__Host-tb-oauth";
const REFRESH = "refresh-token-secret";
const LINK_ERROR = "Already found an entry for username Google_1234567890";

const startDeps = (over = {}) => ({ env: PROD_ENV, log: logger(), ...over });
const cookieValue = (res, name) => setCookies(res).find((c) => c.startsWith(`${name}=`))?.split(";")[0].slice(name.length + 1);

/** Runs /google/start and returns what the browser would hold: the authorize URL and the oauth cookie value. */
async function start(returnTo, over = {}, extraQuery = "") {
  const base = returnTo === undefined ? "/api/auth/google/start" : `/api/auth/google/start?returnTo=${encodeURIComponent(returnTo)}`;
  const path = extraQuery ? base + (base.includes("?") ? "&" : "?") + extraQuery : base;
  // request.url carries the container's bind address (HOSTNAME=0.0.0.0); only the Host header is the public one.
  const res = await handleGoogleStart(new Request(`http://0.0.0.0:3000${path}`, { headers: { host: "travalbee.com" } }), startDeps(over));
  return { res, url: res.headers.get("location") ? new URL(res.headers.get("location"), "https://x.invalid") : null, cookie: cookieValue(res, OAUTH) };
}

// ─── start ────────────────────────────────────────────────────────────────────

test("start: 302 to the Cognito authorize URL (code flow, PKCE S256, Google only) with the oauth cookie", async () => {
  const { res, url, cookie } = await start("/trips");
  assert.equal(res.status, 302);
  assert.equal(url.origin + url.pathname, "https://auth.example.test/oauth2/authorize");
  const q = url.searchParams;
  assert.equal(q.get("response_type"), "code");
  assert.equal(q.get("client_id"), "testclientid123");
  assert.equal(q.get("identity_provider"), "Google");
  assert.equal(q.get("code_challenge_method"), "S256");
  assert.equal(q.get("redirect_uri"), "https://travalbee.com/api/auth/callback", "built from the allowed Host header, not request.url");
  const payload = parseOAuthPayload(cookie);
  assert.equal(payload.state, q.get("state"));
  assert.equal(payload.returnTo, "/trips");
  assert.equal(payload.retried, false);
  assert.equal(await pkceChallenge(payload.verifier), q.get("code_challenge"));
  const header = setCookies(res)[0];
  assert.ok(/HttpOnly/.test(header) && /Secure/.test(header) && /SameSite=Lax/.test(header) && /Max-Age=600/.test(header));
  assert.match(res.headers.get("cache-control"), /no-store/);
});

test("start: reauth=1 adds prompt=login and max_age=0 and keeps the sanitised returnTo; no flag or other values do not", async () => {
  const re = await start("/trips?x=1", {}, "reauth=1");
  assert.equal(re.url.searchParams.get("prompt"), "login");
  assert.equal(re.url.searchParams.get("max_age"), "0");
  assert.equal(re.url.searchParams.get("identity_provider"), "Google");
  const payload = parseOAuthPayload(re.cookie);
  assert.equal(payload.returnTo, "/trips?x=1");
  assert.equal(payload.state, re.url.searchParams.get("state"));
  assert.equal(parseOAuthPayload((await start("//evil.example", {}, "reauth=1")).cookie).returnTo, "/", "returnTo is still sanitised");
  for (const q of ["", "reauth=0", "reauth=true", "reauth=", "reauth=11"]) {
    const plain = await start("/trips", {}, q);
    assert.equal(plain.url.searchParams.get("prompt"), null, q);
    assert.equal(plain.url.searchParams.get("max_age"), null, q);
  }
});

test("start: every flow gets a fresh state and verifier", async () => {
  const a = parseOAuthPayload((await start("/")).cookie);
  const b = parseOAuthPayload((await start("/")).cookie);
  assert.notEqual(a.state, b.state);
  assert.notEqual(a.verifier, b.verifier);
});

test("start: returnTo is sanitised (open-redirect attempts become /)", async () => {
  const attacks = ["//evil.example", "https://evil.example/x", "/\\evil.example", "javascript:alert(1)", "/ok\r\nSet-Cookie: a=b", "evil.example", "///evil.example", "/%0d%0aX", "http://localhost:3000/", ""];
  for (const returnTo of attacks) {
    const { cookie } = await start(returnTo);
    const expected = returnTo === "/%0d%0aX" ? "/%0d%0aX" : "/";
    assert.equal(parseOAuthPayload(cookie).returnTo, expected, JSON.stringify(returnTo));
  }
  assert.equal(parseOAuthPayload((await start(undefined)).cookie).returnTo, "/");
  assert.equal(parseOAuthPayload((await start("/trips/abc?tab=2#top")).cookie).returnTo, "/trips/abc?tab=2#top");
});

test("start: a Host that is not on the allow-list is 400 with no redirect and no cookie", async () => {
  for (const host of ["evil.example", "travalbee.com.evil.example", "localhost:3000", null]) {
    const headers = host ? { host } : {};
    const res = await handleGoogleStart(new Request("http://0.0.0.0:3000/api/auth/google/start", { headers }), startDeps());
    assert.equal(res.status, 400, String(host));
    assert.equal(res.headers.get("location"), null);
    assert.equal(setCookies(res).length, 0);
  }
  // development adds localhost:3000 and uses plain http there
  const dev = await handleGoogleStart(new Request("http://0.0.0.0:3000/api/auth/google/start", { headers: { host: "localhost:3000" } }), startDeps({ env: DEV_ENV }));
  assert.equal(new URL(dev.headers.get("location")).searchParams.get("redirect_uri"), "http://localhost:3000/api/auth/callback");
});

test("start: missing Cognito configuration redirects to the generic error and logs only the cause", async () => {
  const log = logger();
  const res = await handleGoogleStart(new Request("http://0.0.0.0:3000/api/auth/google/start", { headers: { host: "travalbee.com" } }), { env: { ...PROD_ENV, COGNITO_CLIENT_ID: "" }, log });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/?auth_error=google");
  assert.equal(setCookies(res).length, 0);
  assert.equal(log.calls[0].name, "auth_google_start_failed");
});

// ─── callback ─────────────────────────────────────────────────────────────────

function callbackDeps(over = {}) {
  const exchanged = [];
  return {
    env: PROD_ENV, log: logger(), verifyIdToken: realVerify(), ensureProfile: profileSpy(),
    exchangeCode: async (p) => { exchanged.push(p); return { idToken: await makeToken(), accessToken: "access-token-secret", refreshToken: REFRESH, expiresIn: 3600 }; },
    exchanged, ...over,
  };
}
const callback = (query, cookie, deps, host = "travalbee.com") =>
  handleCallback(new Request(`http://0.0.0.0:3000/api/auth/callback?${new URLSearchParams(query)}`, { headers: { host, ...(cookie ? { cookie: `${OAUTH}=${cookie}` } : {}) } }), deps);
const failedCleanly = (res, deps) => {
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/?auth_error=google");
  const names = setCookies(res).map((c) => c.split("=")[0]);
  assert.deepEqual(names, [OAUTH], "only the oauth cookie is touched");
  assert.ok(/Max-Age=0/.test(setCookies(res)[0]), "and it is cleared");
  if (deps) assert.equal(deps.ensureProfile.calls.length, 0);
};

test("callback: matching state -> code exchanged with the stored verifier, session cookies set, oauth cookie cleared, 302 to returnTo, profile upserted once", async () => {
  const flow = await start("/trips");
  const state = new URL(flow.res.headers.get("location")).searchParams.get("state");
  const deps = callbackDeps();
  const res = await callback({ code: "auth-code-1", state }, flow.cookie, deps);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get("location"), "/trips");
  assert.deepEqual(deps.exchanged, [{ code: "auth-code-1", codeVerifier: parseOAuthPayload(flow.cookie).verifier, redirectUri: "https://travalbee.com/api/auth/callback" }]);
  const names = setCookies(res).map((c) => c.split("=")[0]);
  assert.deepEqual(names, [OAUTH, "__Host-tb-id", "__Host-tb-rt"]);
  assert.ok(/Max-Age=0/.test(setCookies(res)[0]));
  assert.ok(setCookies(res)[2].startsWith(`__Host-tb-rt=${REFRESH};`));
  assert.ok(!res.headers.get("set-cookie").includes("access-token-secret"));
  assert.deepEqual(deps.ensureProfile.calls, [SUB]);
  assert.ok(!res.headers.get("location").includes("auth-code-1"));
});

test("callback: a state mismatch (wrong, missing, same length but different, prefix) is rejected before any exchange", async () => {
  const flow = await start("/trips");
  const real = new URL(flow.res.headers.get("location")).searchParams.get("state");
  const flipped = (real[0] === "a" ? "b" : "a") + real.slice(1);
  for (const state of ["wrong", undefined, "", flipped, real.slice(0, -1), real + "x"]) {
    const deps = callbackDeps();
    const query = state === undefined ? { code: "c" } : { code: "c", state };
    failedCleanly(await callback(query, flow.cookie, deps), deps);
    assert.equal(deps.exchanged.length, 0, `state=${state}`);
  }
});

test("callback: no oauth cookie, a garbage cookie, a missing code, a disallowed Host: all generic failures with no exchange", async () => {
  const flow = await start("/");
  const state = new URL(flow.res.headers.get("location")).searchParams.get("state");
  const cases = [
    [{ code: "c", state }, undefined],
    [{ code: "c", state }, "!!not-base64!!"],
    [{ code: "c", state }, "e30"],
    [{ state }, flow.cookie],
    [{ code: "x".repeat(3000), state }, flow.cookie],
  ];
  for (const [query, cookie] of cases) {
    const deps = callbackDeps();
    failedCleanly(await callback(query, cookie, deps), deps);
    assert.equal(deps.exchanged.length, 0);
  }
  const deps = callbackDeps();
  failedCleanly(await callback({ code: "c", state }, flow.cookie, deps, "evil.example"), deps);
  assert.equal(deps.exchanged.length, 0);
});

test("callback: an exchange failure, or an ID token that does not verify, sets no session cookie", async () => {
  const flow = await start("/");
  const state = new URL(flow.res.headers.get("location")).searchParams.get("state");
  const boom = callbackDeps({ exchangeCode: async () => { throw new Error("invalid_grant secret-code"); } });
  failedCleanly(await callback({ code: "c", state }, flow.cookie, boom), boom);
  assert.ok(!boom.log.text().includes("secret-code") && !boom.log.text().includes(flow.cookie));

  const bad = callbackDeps({ exchangeCode: async () => ({ idToken: tamper(await makeToken()), accessToken: "a", refreshToken: REFRESH, expiresIn: 1 }) });
  failedCleanly(await callback({ code: "c", state }, flow.cookie, bad), bad);
});

test("callback: a provider error is a generic redirect with no description in the URL", async () => {
  const flow = await start("/trips");
  const deps = callbackDeps();
  const res = await callback({ error: "access_denied", error_description: "user cancelled secret-detail", state: "whatever" }, flow.cookie, deps);
  failedCleanly(res, deps);
  assert.ok(!res.headers.get("location").includes("secret-detail"));
  assert.equal(deps.exchanged.length, 0);
});

test("callback: a stored returnTo is re-sanitised (a forged cookie cannot redirect off-site)", async () => {
  const forged = serializeOAuthPayload({ state: "s".repeat(43), verifier: "v".repeat(43), returnTo: "//evil.example", retried: false });
  const deps = callbackDeps();
  const res = await callback({ code: "c", state: "s".repeat(43) }, forged, deps);
  assert.equal(res.headers.get("location"), "/");
});

test("callback: the 'Already found an entry for username' error restarts authorize exactly ONCE", async () => {
  const flow = await start("/trips");
  const first = parseOAuthPayload(flow.cookie);

  // 1st time: restart, new oauth cookie with retried=true, fresh state and verifier, same returnTo
  const deps = callbackDeps();
  const r1 = await callback({ error: "invalid_request", error_description: LINK_ERROR }, flow.cookie, deps);
  assert.equal(r1.status, 302);
  const to = new URL(r1.headers.get("location"));
  assert.equal(to.origin + to.pathname, "https://auth.example.test/oauth2/authorize");
  assert.equal(to.searchParams.get("identity_provider"), "Google");
  assert.equal(to.searchParams.get("redirect_uri"), "https://travalbee.com/api/auth/callback");
  const second = parseOAuthPayload(cookieValue(r1, OAUTH));
  assert.equal(second.retried, true);
  assert.equal(second.returnTo, "/trips");
  assert.notEqual(second.state, first.state);
  assert.notEqual(second.verifier, first.verifier);
  assert.equal(to.searchParams.get("state"), second.state);
  assert.equal(await pkceChallenge(second.verifier), to.searchParams.get("code_challenge"));
  assert.equal(deps.exchanged.length, 0);
  assert.equal(setCookies(r1).length, 1, "no session cookies on the restart");

  // 2nd time (cookie now says retried): generic failure, no further loop
  const deps2 = callbackDeps();
  const r2 = await callback({ error: "invalid_request", error_description: LINK_ERROR }, cookieValue(r1, OAUTH), deps2);
  failedCleanly(r2, deps2);

  // the retried flow still completes normally with its own state
  const deps3 = callbackDeps();
  const r3 = await callback({ code: "c2", state: second.state }, cookieValue(r1, OAUTH), deps3);
  assert.equal(r3.headers.get("location"), "/trips");
  assert.equal(deps3.exchanged[0].codeVerifier, second.verifier);
});

test("callback: other provider errors never trigger the retry, and a retry needs the oauth cookie", async () => {
  const flow = await start("/");
  for (const description of ["User is not authorized", "invalid_request", undefined]) {
    const deps = callbackDeps();
    const q = description === undefined ? { error: "server_error" } : { error: "invalid_request", error_description: description };
    failedCleanly(await callback(q, flow.cookie, deps), deps);
  }
  const deps = callbackDeps();
  failedCleanly(await callback({ error: "invalid_request", error_description: LINK_ERROR }, undefined, deps), deps);
});

test("callback: logs never hold the code, state, tokens or the oauth cookie", async () => {
  const flow = await start("/");
  const state = new URL(flow.res.headers.get("location")).searchParams.get("state");
  const deps = callbackDeps({ exchangeCode: async () => { throw new Error("nope auth-code-xyz"); } });
  await callback({ code: "auth-code-xyz", state }, flow.cookie, deps);
  await callback({ code: "auth-code-xyz", state: "wrong-state-value" }, flow.cookie, deps);
  assert.ok(deps.log.calls.length > 0);
  for (const secret of ["auth-code-xyz", state, "wrong-state-value", flow.cookie, parseOAuthPayload(flow.cookie).verifier]) assert.ok(!deps.log.text().includes(secret), secret);
});
