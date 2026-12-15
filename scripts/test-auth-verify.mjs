// ID-token verification and the server facade (src/lib/auth/verify.ts, src/lib/auth.ts).
// No network: keys come from a local keypair via an injected resolver.
// Run: node --test scripts/test-auth-verify.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { SignJWT } from "jose";
import { verifyIdToken, verifyIdTokenDetailed } from "../src/lib/auth/verify.ts";
import { authFromCookies, userFromCookies, requireUserFromCookies, AuthError, isAdmin } from "../src/lib/auth.ts";
import { isAdminUserId } from "../src/lib/auth/config.ts";
import { PROD_ENV, ISS, CLIENT_ID, keys, otherKeys, keyResolver, makeToken, noneToken, tamper, silent } from "./auth-test-helpers.mjs";

const SUB = "11111111-2222-3333-4444-555555555555";
const opts = () => ({ env: PROD_ENV, keyResolver, log: silent() });

test("a valid ID token yields its claims, sub included", async () => {
  const claims = await verifyIdToken(await makeToken(), opts());
  assert.equal(claims?.sub, SUB);
  assert.equal(claims?.email, "ada@example.com");
});

test("expired token: null, reported as expired with the username of the signature-verified payload", async () => {
  const token = await makeToken({ expIn: -60, claims: { "cognito:username": "Google_777" } });
  assert.equal(await verifyIdToken(token, opts()), null);
  assert.deepEqual(await verifyIdTokenDetailed(token, opts()), { ok: false, reason: "expired", username: "Google_777" });
  const noName = await makeToken({ expIn: -60, omit: ["cognito:username"] });
  assert.deepEqual(await verifyIdTokenDetailed(noName, opts()), { ok: false, reason: "expired", username: null });
});

test("an expired token only counts as expired if everything else about it checks out", async () => {
  const bad = {
    "foreign signature": await makeToken({ expIn: -60, key: otherKeys.privateKey }),
    "wrong audience": await makeToken({ expIn: -60, aud: "other" }),
    "wrong issuer": await makeToken({ expIn: -60, iss: "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_OTHER" }),
    "expired access token": await makeToken({ expIn: -60, claims: { token_use: "access" } }),
    "tampered": tamper(await makeToken({ expIn: -60 })),
    "no sub": await makeToken({ expIn: -60, omit: ["sub"] }),
  };
  for (const [name, token] of Object.entries(bad)) {
    assert.deepEqual(await verifyIdTokenDetailed(token, opts()), { ok: false, reason: "invalid" }, name);
  }
});

test("rejected: wrong issuer, wrong audience, access token, missing claims", async () => {
  const bad = {
    "wrong issuer": await makeToken({ iss: "https://cognito-idp.us-east-2.amazonaws.com/us-east-2_OTHER" }),
    "wrong audience": await makeToken({ aud: "someone-else" }),
    "token_use access": await makeToken({ claims: { token_use: "access" } }),
    "no token_use": await makeToken({ omit: ["token_use"] }),
    "no sub": await makeToken({ omit: ["sub"] }),
    "no exp": await makeToken({ omit: ["exp"] }),
    "no aud": await makeToken({ omit: ["aud"] }),
    "no iss": await makeToken({ omit: ["iss"] }),
  };
  for (const [name, token] of Object.entries(bad)) {
    const r = await verifyIdTokenDetailed(token, opts());
    assert.deepEqual(r, { ok: false, reason: "invalid" }, name);
  }
});

test("rejected: tampered payload, signature from another key, alg none, HS256", async () => {
  const good = await makeToken();
  assert.equal(await verifyIdToken(tamper(good), opts()), null, "tampered");
  assert.equal(await verifyIdToken(await makeToken({ key: otherKeys.privateKey }), opts()), null, "foreign key");
  assert.equal(await verifyIdToken(noneToken(), opts()), null, "alg none");
  // HS256 signed with the public key bytes as the secret (classic confusion attack)
  const hs = await new SignJWT({ token_use: "id" }).setProtectedHeader({ alg: "HS256" }).setSubject("x").setIssuer(ISS)
    .setAudience(CLIENT_ID).setExpirationTime("1h").sign(new TextEncoder().encode("secret-secret-secret-secret-secret"));
  assert.equal(await verifyIdToken(hs, opts()), null, "HS256");
  assert.equal(await verifyIdToken("not.a.jwt", opts()), null);
  assert.equal(await verifyIdToken("", opts()), null);
  assert.equal(await verifyIdToken(undefined, opts()), null);
});

test("only RS256 is accepted: an HS256 token verifies against nothing even when the resolver hands back its secret", async () => {
  const secret = new TextEncoder().encode("secret-secret-secret-secret-secret");
  const hs = await new SignJWT({ token_use: "id" }).setProtectedHeader({ alg: "HS256" }).setSubject("x").setIssuer(ISS)
    .setAudience(CLIENT_ID).setExpirationTime("1h").sign(secret);
  assert.equal(await verifyIdToken(hs, { env: PROD_ENV, keyResolver: async () => secret, log: silent() }), null);
});

test("fail closed: JWKS fetch failure is null + 'unavailable' + a structured log without token content", async () => {
  const token = await makeToken();
  const log = silent();
  const failing = async () => { throw new TypeError("fetch failed"); };
  const r = await verifyIdTokenDetailed(token, { env: PROD_ENV, keyResolver: failing, log });
  assert.deepEqual(r, { ok: false, reason: "unavailable" });
  assert.equal(await verifyIdToken(token, { env: PROD_ENV, keyResolver: failing, log }), null);
  assert.ok(log.calls.length >= 1);
  assert.equal(log.calls[0].name, "auth_verify_unavailable");
  assert.ok(!JSON.stringify(log.calls).includes(token.slice(0, 20)), "no token content in the log");
});

test("an unknown key id is an invalid token, not an outage", async () => {
  const { errors } = await import("jose");
  const unknownKid = async () => { throw new errors.JWKSNoMatchingKey(); };
  const r = await verifyIdTokenDetailed(await makeToken(), { env: PROD_ENV, keyResolver: unknownKid, log: silent() });
  assert.deepEqual(r, { ok: false, reason: "invalid" });
});

test("missing Cognito config: null (unavailable), never a throw", async () => {
  const r = await verifyIdTokenDetailed(await makeToken(), { env: {}, keyResolver, log: silent() });
  assert.deepEqual(r, { ok: false, reason: "unavailable" });
});

// ─── Facade ───────────────────────────────────────────────────────────────────
const jar = (cookies) => (name) => cookies[name];
const fo = () => ({ env: PROD_ENV, keyResolver, log: silent() });

test("auth: signed out is { userId: null }", async () => {
  assert.deepEqual(await authFromCookies(jar({}), fo()), { userId: null });
});

test("auth: a valid ID-token cookie gives { userId: sub }", async () => {
  const token = await makeToken();
  assert.deepEqual(await authFromCookies(jar({ "__Host-tb-id": token }), fo()), { userId: SUB });
});

test("auth: expired, tampered, or the wrong cookie name all give { userId: null }", async () => {
  assert.deepEqual(await authFromCookies(jar({ "__Host-tb-id": await makeToken({ expIn: -5 }) }), fo()), { userId: null });
  assert.deepEqual(await authFromCookies(jar({ "__Host-tb-id": tamper(await makeToken()) }), fo()), { userId: null });
  // the unprefixed dev name must not be honoured in production
  assert.deepEqual(await authFromCookies(jar({ "tb-id": await makeToken() }), fo()), { userId: null });
});

test("getCurrentUser shape: password user vs Google user, unverified email", async () => {
  const pw = await userFromCookies(jar({ "__Host-tb-id": await makeToken() }), fo());
  assert.deepEqual(pw, { userId: SUB, email: "ada@example.com", emailVerified: true, provider: "password", cognitoUsername: SUB });
  const g = await userFromCookies(jar({ "__Host-tb-id": await makeToken({ claims: { identities: [{ providerName: "Google" }], "cognito:username": "Google_42", email_verified: "true" } }) }), fo());
  assert.equal(g.provider, "google");
  assert.equal(g.emailVerified, true);
  assert.equal(g.cognitoUsername, "Google_42");
  const unv = await userFromCookies(jar({ "__Host-tb-id": await makeToken({ claims: { email_verified: false } }) }), fo());
  assert.equal(unv.emailVerified, false);
  assert.equal(await userFromCookies(jar({}), fo()), null);
});

test("auth({ checkRevoked }): a revoked session is signed out, others are not; without the option Redis is never asked", async () => {
  const token = await makeToken();
  const asked = [];
  const revoked = { isRevoked: async (sub, iat) => { asked.push({ sub, iat: typeof iat }); return true; } };
  const live = { isRevoked: async () => false };
  assert.deepEqual(await authFromCookies(jar({ "__Host-tb-id": token }), { ...fo(), checkRevoked: true, revocation: revoked }), { userId: null });
  assert.deepEqual(asked, [{ sub: SUB, iat: "number" }], "passes the token's iat");
  assert.deepEqual(await authFromCookies(jar({ "__Host-tb-id": token }), { ...fo(), checkRevoked: true, revocation: live }), { userId: SUB });
  assert.deepEqual(await authFromCookies(jar({ "__Host-tb-id": token }), { ...fo(), revocation: revoked }), { userId: SUB }, "not asked by default");
  assert.equal(await userFromCookies(jar({ "__Host-tb-id": token }), { ...fo(), checkRevoked: true, revocation: revoked }), null);
  await assert.rejects(requireUserFromCookies(jar({ "__Host-tb-id": token }), { ...fo(), checkRevoked: true, revocation: revoked }), AuthError);
  assert.equal((await requireUserFromCookies(jar({ "__Host-tb-id": token }), { ...fo(), checkRevoked: true, revocation: live })).userId, SUB);
  await assert.rejects(requireUserFromCookies(jar({}), fo()), AuthError);
});

test("AuthError carries code UNAUTHENTICATED and status 401", () => {
  const e = new AuthError();
  assert.ok(e instanceof Error);
  assert.equal(e.code, "UNAUTHENTICATED");
  assert.equal(e.status, 401);
});

test("isAdmin: trims ADMIN_USER_ID (trailing newline), unset means nobody", () => {
  assert.equal(isAdmin(SUB, { ADMIN_USER_ID: `${SUB}\n` }), true);
  assert.equal(isAdmin(SUB, { ADMIN_USER_ID: `  ${SUB}  ` }), true);
  assert.equal(isAdmin(SUB, { ADMIN_USER_ID: "someone-else" }), false);
  assert.equal(isAdmin(SUB, {}), false);
  assert.equal(isAdmin(SUB, { ADMIN_USER_ID: "   " }), false);
  assert.equal(isAdmin(null, { ADMIN_USER_ID: "   " }), false);
  assert.equal(isAdmin(undefined, { ADMIN_USER_ID: "x" }), false);
  assert.equal(isAdminUserId("", { ADMIN_USER_ID: "" }), false, "empty must never equal empty");
});
