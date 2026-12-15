// /api/auth/sign-in, sign-out and session (src/lib/auth/handlers/*) with a recording Cognito fake and
// REAL ID-token verification against a throwaway key. No network, no Redis, no database.
// Run: node --test scripts/test-auth-routes-session.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleSignIn } from "../src/lib/auth/handlers/signIn.ts";
import { handleSignOut } from "../src/lib/auth/handlers/signOut.ts";
import { handleSession } from "../src/lib/auth/handlers/session.ts";
import { ensureProfile } from "../src/lib/auth/handlers/profile.ts";
import { tamper, otherKeys } from "./auth-test-helpers.mjs";
import {
  PROD_ENV, SUB, post, get, json, setCookies, logger, fakeCognito, cognitoError, limiter, HIT, OUTAGE_OPEN, makeToken, realVerify, profileSpy,
} from "./test-auth-routes-helpers.mjs";

const IP = "203.0.113.9";
const PASSWORD = "Correct-Horse-9";
const ACCESS = "access-token-secret";
const REFRESH = "refresh-token-secret";

async function signInDeps(over = {}) {
  return {
    env: PROD_ENV, log: logger(), clientIp: () => IP,
    cognito: fakeCognito(), limitSignInIp: limiter(), limitSignInEmail: limiter(), limitResendEmail: limiter(),
    verifyIdToken: realVerify(), ensureProfile: profileSpy(), ...over,
  };
}
// A Cognito fake whose sign-in answers `idToken`.
function cognitoWith(idToken, fail = {}) {
  const c = fakeCognito(fail);
  c.signInWithPassword = async (arg) => {
    c.calls.push({ name: "signInWithPassword", arg });
    if (fail.signInWithPassword) throw fail.signInWithPassword;
    return { idToken, accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 3600 };
  };
  return c;
}
const body = (over = {}) => ({ email: "  Ada@Example.com ", password: PASSWORD, ...over });
const signIn = (deps, b = body(), opts) => handleSignIn(post("/api/auth/sign-in", b, opts), deps);

// ─── sign-in ──────────────────────────────────────────────────────────────────

test("sign-in: verifies the ID token, sets exactly the two __Host- session cookies, discards the access token, upserts the profile once", async () => {
  const idToken = await makeToken({ claims: { email: "ada@example.com" } });
  const deps = await signInDeps({ cognito: cognitoWith(idToken) });
  const res = await signIn(deps);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { ok: true, user: { userId: SUB, email: "ada@example.com", provider: "password" } });
  const cookies = setCookies(res);
  assert.equal(cookies.length, 2);
  assert.ok(cookies[0].startsWith(`__Host-tb-id=${idToken};`));
  assert.ok(cookies[1].startsWith(`__Host-tb-rt=${REFRESH};`));
  for (const c of cookies) assert.ok(/HttpOnly/.test(c) && /Secure/.test(c) && /SameSite=Lax/.test(c) && !/Domain=/i.test(c));
  assert.ok(!res.headers.get("set-cookie").includes(ACCESS) && !text.includes(ACCESS), "access token discarded");
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.deepEqual(deps.ensureProfile.calls, [SUB], "profile upserted exactly once, keyed by sub");
  assert.deepEqual(deps.cognito.calls, [{ name: "signInWithPassword", arg: { email: "ada@example.com", password: PASSWORD } }], "email trimmed and lower-cased");
  assert.deepEqual(deps.limitSignInIp.keys, [IP]);
  assert.deepEqual(deps.limitSignInEmail.keys, ["ada@example.com"]);
});

test("sign-in: a Google-linked ID token reports provider google", async () => {
  const idToken = await makeToken({ claims: { identities: [{ providerName: "Google" }] } });
  const res = await signIn(await signInDeps({ cognito: cognitoWith(idToken) }));
  assert.equal((await json(res)).user.provider, "google");
});

test("sign-in: an ID token that does not verify sets NO cookies and creates no profile", async () => {
  const good = await makeToken();
  const bad = [
    tamper(good),
    await makeToken({ key: otherKeys.privateKey }),
    await makeToken({ aud: "someone-else" }),
    await makeToken({ iss: "https://evil.example/pool" }),
    await makeToken({ claims: { token_use: "access" } }),
    await makeToken({ expIn: -60 }),
    "not-a-jwt",
  ];
  for (const idToken of bad) {
    const deps = await signInDeps({ cognito: cognitoWith(idToken) });
    const res = await signIn(deps);
    assert.equal(res.status, 503);
    assert.equal((await json(res)).code, "UNAVAILABLE");
    assert.equal(setCookies(res).length, 0, "no Set-Cookie");
    assert.equal(res.headers.get("set-cookie"), null);
    assert.equal(deps.ensureProfile.calls.length, 0);
  }
});

test("sign-in: a token whose value cannot live in a cookie sets nothing", async () => {
  const idToken = await makeToken();
  const deps = await signInDeps({ cognito: cognitoWith(idToken), verifyIdToken: async () => ({ sub: SUB, token_use: "id" }) });
  deps.cognito.signInWithPassword = async () => ({ idToken: 'abc"def', accessToken: ACCESS, refreshToken: REFRESH, expiresIn: 1 });
  const res = await signIn(deps);
  assert.equal(res.status, 503);
  assert.equal(setCookies(res).length, 0);
});

test("sign-in: wrong password, unknown user and every other credential failure give the SAME body", async () => {
  const seen = new Set();
  for (const type of ["NotAuthorizedException", "UserNotFoundException", "PasswordResetRequiredException"]) {
    const deps = await signInDeps({ cognito: cognitoWith("x", { signInWithPassword: cognitoError("INVALID_CREDENTIALS", type) }) });
    const res = await signIn(deps);
    assert.equal(res.status, 401);
    assert.equal(setCookies(res).length, 0);
    seen.add(await res.text());
  }
  assert.equal(seen.size, 1);
  assert.equal(JSON.parse([...seen][0]).code, "INVALID_CREDENTIALS");
  assert.ok(!/ada@|NotFound|Authorized/i.test([...seen][0]));
});

test("sign-in: USER_NOT_CONFIRMED is 401 with the code, silently resends a code, sets no cookies", async () => {
  const deps = await signInDeps({ cognito: cognitoWith("x", { signInWithPassword: cognitoError("USER_NOT_CONFIRMED") }) });
  const res = await signIn(deps);
  assert.equal(res.status, 401);
  assert.equal((await json(res)).code, "USER_NOT_CONFIRMED");
  assert.equal(setCookies(res).length, 0);
  assert.deepEqual(deps.cognito.calls.map((c) => c.name), ["signInWithPassword", "resendConfirmationCode"]);
  assert.deepEqual(deps.cognito.calls[1].arg, { email: "ada@example.com" });
  assert.equal(deps.ensureProfile.calls.length, 0);
});

test("sign-in: the silent resend uses the resend budget keyed by email", async () => {
  const deps = await signInDeps({ cognito: cognitoWith("x", { signInWithPassword: cognitoError("USER_NOT_CONFIRMED") }), limitEmailAction: limiter(HIT) });
  assert.equal((await signIn(deps)).status, 401);
  assert.deepEqual(deps.limitResendEmail.keys, ["ada@example.com"]);
  assert.deepEqual(deps.cognito.calls.map((c) => c.name), ["signInWithPassword", "resendConfirmationCode"], "a stray sign-up budget limiter is never consulted");
});

test("sign-in: the silent resend is rate limited and its failure is ignored", async () => {
  const limited = await signInDeps({ cognito: cognitoWith("x", { signInWithPassword: cognitoError("USER_NOT_CONFIRMED") }), limitResendEmail: limiter(HIT) });
  assert.equal((await signIn(limited)).status, 401);
  assert.deepEqual(limited.cognito.calls.map((c) => c.name), ["signInWithPassword"], "no resend past the resend limit");

  const failing = await signInDeps({ cognito: cognitoWith("x", { signInWithPassword: cognitoError("USER_NOT_CONFIRMED"), resendConfirmationCode: new Error("boom ada@example.com") }) });
  const res = await signIn(failing);
  assert.equal((await json(res)).code, "USER_NOT_CONFIRMED");
  assert.ok(!failing.log.text().includes("ada@example.com"));
});

test("sign-in: limiters are open: a real hit is 429, an outage lets the sign-in through, no client IP skips only the IP limiter", async () => {
  const idToken = await makeToken();
  const ipHit = await signInDeps({ cognito: cognitoWith(idToken), limitSignInIp: limiter(HIT) });
  const r1 = await signIn(ipHit);
  assert.equal(r1.status, 429);
  assert.ok(r1.headers.get("retry-after"));
  assert.equal(ipHit.cognito.calls.length, 0);
  const emailHit = await signInDeps({ cognito: cognitoWith(idToken), limitSignInEmail: limiter(HIT) });
  assert.equal((await signIn(emailHit)).status, 429);
  assert.equal(emailHit.cognito.calls.length, 0);

  const outage = await signInDeps({ cognito: cognitoWith(idToken), limitSignInIp: limiter(OUTAGE_OPEN), limitSignInEmail: limiter(OUTAGE_OPEN) });
  assert.equal((await signIn(outage)).status, 200);
  const noIp = await signInDeps({ cognito: cognitoWith(idToken), clientIp: () => null });
  assert.equal((await signIn(noIp)).status, 200);
  assert.equal(noIp.limitSignInIp.keys.length, 0);
  assert.equal(noIp.limitSignInEmail.keys.length, 1);
});

test("sign-in: CSRF and validation stop before any limiter or Cognito call", async () => {
  const cases = [
    [body(), { headers: { origin: null } }, 403],
    [body(), { headers: { origin: "https://evil.example" } }, 403],
    [body(), { headers: { "content-type": "text/plain" } }, 403],
    [body({ email: "nope" }), undefined, 400],
    [body({ password: "" }), undefined, 400],
    [body({ password: "x".repeat(129) }), undefined, 400],
    [{ email: "a@b.co" }, undefined, 400],
    ["{", undefined, 400],
    [JSON.stringify({ ...body(), pad: "x".repeat(5000) }), undefined, 400],
  ];
  for (const [b, opts, status] of cases) {
    const deps = await signInDeps();
    const res = await signIn(deps, b, opts);
    assert.equal(res.status, status);
    assert.equal(deps.cognito.calls.length + deps.limitSignInEmail.keys.length + deps.limitSignInIp.keys.length, 0);
  }
});

test("sign-in: a database failure creating the profile does not block signing in, and is logged without PII", async () => {
  const idToken = await makeToken();
  const deps = await signInDeps({ cognito: cognitoWith(idToken), ensureProfile: async () => { throw new Error("db down for ada@example.com"); } });
  const res = await signIn(deps);
  assert.equal(res.status, 200);
  assert.equal(setCookies(res).length, 2);
  assert.ok(deps.log.calls.some((c) => c.name === "auth_profile_upsert_failed"));
  assert.ok(!deps.log.text().includes("ada@example.com"));
});

test("sign-in: Cognito unavailable is 503; logs never hold the password, tokens or email", async () => {
  const idToken = await makeToken();
  const down = await signInDeps({ cognito: cognitoWith(idToken, { signInWithPassword: cognitoError("UNAVAILABLE", "InternalErrorException") }) });
  assert.equal((await signIn(down)).status, 503);
  const unverified = await signInDeps({ cognito: cognitoWith(tamper(idToken)) });
  await signIn(unverified);
  for (const d of [down, unverified]) {
    assert.ok(d.log.calls.length > 0);
    for (const secret of [PASSWORD, ACCESS, REFRESH, "ada@example.com", idToken]) assert.ok(!d.log.text().includes(secret), secret);
  }
});

test("profile: ensureProfile is an upsert with an EMPTY update, so an existing profile is never reset", async () => {
  const calls = [];
  await ensureProfile({ userProfile: { upsert: async (args) => { calls.push(args); } } }, SUB);
  assert.deepEqual(calls, [{ where: { id: SUB }, create: { id: SUB }, update: {} }]);
});

// ─── sign-out ─────────────────────────────────────────────────────────────────

async function signOutDeps(over = {}) {
  const admin = [];
  const revoked = [];
  return {
    env: PROD_ENV, log: logger(), cognito: fakeCognito(), verifyIdToken: realVerify(),
    adminUserGlobalSignOut: async (u) => { admin.push(u); },
    markRevoked: async (s) => { revoked.push(s); return true; },
    admin, revoked, ...over,
  };
}
const cookieHeader = async (over = {}) => `__Host-tb-id=${over.id ?? (await makeToken())}; __Host-tb-rt=${over.rt ?? REFRESH}`;
const signOut = async (deps, b = {}, cookie) => handleSignOut(post("/api/auth/sign-out", b, { headers: cookie ? { cookie } : {} }), deps);
const cleared = (res) => setCookies(res).map((c) => c.split("=")[0]).sort();

test("sign-out: revokes the refresh token, clears both cookies, no admin call", async () => {
  const deps = await signOutDeps();
  const res = await signOut(deps, {}, await cookieHeader());
  assert.deepEqual(await json(res), { ok: true });
  assert.deepEqual(deps.cognito.calls, [{ name: "revokeToken", arg: { refreshToken: REFRESH } }]);
  assert.deepEqual(cleared(res), ["__Host-tb-id", "__Host-tb-rt"]);
  for (const c of setCookies(res)) assert.ok(/Max-Age=0/.test(c));
  assert.deepEqual([deps.admin, deps.revoked], [[], []]);
});

test("sign-out: still clears the cookies when revoke fails, with no cookies, and with an empty body", async () => {
  const failing = await signOutDeps({ cognito: fakeCognito({ revokeToken: cognitoError("UNAVAILABLE") }) });
  const res = await signOut(failing, {}, await cookieHeader());
  assert.equal(res.status, 200);
  assert.deepEqual(cleared(res), ["__Host-tb-id", "__Host-tb-rt"]);

  const none = await signOutDeps();
  const r2 = await signOut(none, {});
  assert.equal(r2.status, 200);
  assert.equal(none.cognito.calls.length, 0);
  assert.deepEqual(cleared(r2), ["__Host-tb-id", "__Host-tb-rt"]);

  const r3 = await handleSignOut(post("/api/auth/sign-out", ""), await signOutDeps());
  assert.equal(r3.status, 200);
});

test("sign-out everywhere: needs a verified session, then global sign-out (by cognito:username) + markRevoked(sub) + revoke", async () => {
  const deps = await signOutDeps();
  const idToken = await makeToken({ claims: { "cognito:username": "Google_12345" } });
  const res = await signOut(deps, { everywhere: true }, await cookieHeader({ id: idToken }));
  assert.equal(res.status, 200);
  assert.deepEqual(deps.admin, ["Google_12345"]);
  assert.deepEqual(deps.revoked, [SUB]);
  assert.deepEqual(deps.cognito.calls.map((c) => c.name), ["revokeToken"]);
  assert.deepEqual(cleared(res), ["__Host-tb-id", "__Host-tb-rt"]);
});

test("sign-out everywhere: no session, a tampered or expired token is 401 with NO admin call and NO revocation marker, cookies still cleared", async () => {
  const bad = [undefined, tamper(await makeToken()), await makeToken({ expIn: -60 }), await makeToken({ key: otherKeys.privateKey }), "junk"];
  for (const id of bad) {
    const deps = await signOutDeps();
    const cookie = id === undefined ? `__Host-tb-rt=${REFRESH}` : await cookieHeader({ id });
    const res = await signOut(deps, { everywhere: true }, cookie);
    assert.equal(res.status, 401);
    assert.equal((await json(res)).code, "INVALID_CREDENTIALS");
    assert.deepEqual([deps.admin, deps.revoked], [[], []]);
    assert.deepEqual(cleared(res), ["__Host-tb-id", "__Host-tb-rt"]);
  }
});

test("sign-out everywhere: when Cognito's admin call fails the answer is 503, the marker is still written, cookies are cleared", async () => {
  const deps = await signOutDeps({ adminUserGlobalSignOut: async () => { throw new Error("denied"); } });
  const res = await signOut(deps, { everywhere: true }, await cookieHeader());
  assert.equal(res.status, 503);
  assert.deepEqual(deps.revoked, [SUB]);
  assert.deepEqual(cleared(res), ["__Host-tb-id", "__Host-tb-rt"]);
});

test("sign-out: CSRF is enforced (no revoke, no admin call) and a non-boolean everywhere is 400", async () => {
  const deps = await signOutDeps();
  const csrf = await handleSignOut(post("/api/auth/sign-out", { everywhere: true }, { headers: { origin: "https://evil.example", cookie: await cookieHeader() } }), deps);
  assert.equal(csrf.status, 403);
  assert.deepEqual([deps.cognito.calls.length, deps.admin.length, deps.revoked.length], [0, 0, 0]);
  assert.equal(setCookies(csrf).length, 0);
  assert.equal((await signOut(deps, { everywhere: "yes" })).status, 400);
});

// ─── session ──────────────────────────────────────────────────────────────────

const session = (cookie, deps = {}) => handleSession(get("/api/auth/session", { headers: cookie ? { cookie } : {} }), { env: PROD_ENV, log: logger(), verifyIdToken: realVerify(), ...deps });

test("session: a verified ID cookie gives { userId, email, provider }, uncached, with no Set-Cookie", async () => {
  const res = await session(await cookieHeader());
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { userId: SUB, email: "ada@example.com", provider: "password" });
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.match(res.headers.get("cache-control"), /private/);
  assert.equal(res.headers.get("set-cookie"), null);
  const google = await session(await cookieHeader({ id: await makeToken({ claims: { identities: [{}] } }) }));
  assert.equal((await json(google)).provider, "google");
});

test("session: no cookie, tampered, expired, wrong-key or wrong-audience tokens give { userId: null }", async () => {
  const none = await session(undefined);
  assert.deepEqual(await json(none), { userId: null });
  assert.match(none.headers.get("cache-control"), /no-store/);
  const bad = [tamper(await makeToken()), await makeToken({ expIn: -60 }), await makeToken({ key: otherKeys.privateKey }), await makeToken({ aud: "x" }), "junk"];
  for (const id of bad) assert.deepEqual(await json(await session(`__Host-tb-id=${id}`)), { userId: null });
  // the dev (unprefixed) cookie name is not accepted in strict mode
  assert.deepEqual(await json(await session(`tb-id=${await makeToken()}`)), { userId: null });
});
