// refreshSession (src/lib/auth/session.ts) and revocation (src/lib/auth/revocation.ts).
// Cognito is a fake fetch, keys come from a local keypair. Run: node --test scripts/test-auth-session.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { refreshSession } from "../src/lib/auth/session.ts";
import { createRevocation, revokedKey, REVOKED_TTL_S } from "../src/lib/auth/revocation.ts";
import { PROD_ENV, DEV_ENV, keyResolver, makeToken, otherKeys, silent } from "./auth-test-helpers.mjs";

const SUB = "11111111-2222-3333-4444-555555555555";

function cognito(reply) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, target: init.headers["X-Amz-Target"], body: JSON.parse(init.body) });
    const r = typeof reply === "function" ? await reply() : reply;
    if (r instanceof Error) throw r;
    return new Response(JSON.stringify(r.json ?? {}), { status: r.status ?? 200 });
  };
  fn.calls = calls;
  return fn;
}
const run = (cookies, fetch, extra = {}) => refreshSession({ cookies, fetch, env: PROD_ENV, keyResolver, log: silent(), ...extra });
const NOT_AUTHORIZED = { status: 400, json: { __type: "NotAuthorizedException" } };

test("valid ID token: userId, no cookie changes, Cognito not called", async () => {
  const f = cognito({});
  const r = await run(`__Host-tb-id=${await makeToken()}; __Host-tb-rt=rt-1; theme=dark`, f);
  assert.deepEqual(r, { userId: SUB, setCookies: [] });
  assert.equal(f.calls.length, 0);
});

test("no session cookies at all: guest, nothing to do", async () => {
  const f = cognito({});
  assert.deepEqual(await run("theme=dark", f), { userId: null, setCookies: [] });
  assert.deepEqual(await run(null, f), { userId: null, setCookies: [] });
  assert.equal(f.calls.length, 0);
});

test("expired ID token + refresh cookie: refreshes, sets only a new ID cookie, rewrites the Cookie header", async () => {
  const expired = await makeToken({ expIn: -120 });
  const fresh = await makeToken();
  const f = cognito({ json: { AuthenticationResult: { IdToken: fresh, AccessToken: "acc", ExpiresIn: 3600 } } });
  const r = await run(`theme=dark; __Host-tb-id=${expired}; __Host-tb-rt=rt-1`, f);
  assert.equal(r.userId, SUB);
  assert.equal(r.setCookies.length, 1, "refresh token cookie is untouched");
  assert.ok(r.setCookies[0].startsWith(`__Host-tb-id=${fresh};`));
  assert.ok(r.setCookies[0].includes("HttpOnly") && r.setCookies[0].includes("Secure") && r.setCookies[0].includes("Max-Age=2592000"));
  assert.equal(r.requestCookieHeader, `theme=dark; __Host-tb-id=${fresh}; __Host-tb-rt=rt-1`);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].target, "AWSCognitoIdentityProviderService.InitiateAuth");
  assert.equal(f.calls[0].body.AuthFlow, "REFRESH_TOKEN_AUTH");
  assert.equal(f.calls[0].body.AuthParameters.REFRESH_TOKEN, "rt-1");
  assert.ok(f.calls[0].body.AuthParameters.SECRET_HASH);
});

test("refresh uses the cognito:username of the signature-verified expired token for SECRET_HASH", async () => {
  const { computeSecretHash } = await import("../src/lib/auth/secretHash.ts");
  const expired = await makeToken({ expIn: -120, claims: { "cognito:username": "Google_777" } });
  const f = cognito({ json: { AuthenticationResult: { IdToken: await makeToken(), AccessToken: "a" } } });
  await run(`__Host-tb-id=${expired}; __Host-tb-rt=rt-1`, f);
  assert.equal(f.calls[0].body.AuthParameters.SECRET_HASH, await computeSecretHash("Google_777", "testclientid123", "testclientsecret456"));
});

test("an expired token without a cognito:username cannot be refreshed: cleared, no Cognito call", async () => {
  const f = cognito({});
  const r = await run(`__Host-tb-id=${await makeToken({ expIn: -120, omit: ["cognito:username"] })}; __Host-tb-rt=rt-1`, f);
  assert.equal(r.userId, null);
  assert.equal(f.calls.length, 0);
  assert.equal(r.setCookies.length, 2);
});

test("refresh DEFINITIVELY rejected (NotAuthorized): guest, both cookies cleared, bad cookies removed from the request", async () => {
  const expired = await makeToken({ expIn: -120 });
  const r = await run(`theme=dark; __Host-tb-id=${expired}; __Host-tb-rt=rt-1`, cognito(NOT_AUTHORIZED));
  assert.equal(r.userId, null);
  assert.equal(r.setCookies.length, 2);
  assert.ok(r.setCookies.every((c) => c.includes("Max-Age=0")));
  assert.ok(r.setCookies[0].startsWith("__Host-tb-id=;") && r.setCookies[1].startsWith("__Host-tb-rt=;"));
  assert.equal(r.requestCookieHeader, "theme=dark");
});

test("refresh fails for any OTHER reason (network, 5xx, 429, throttling, timeout, odd reply, missing config): guest, cookies untouched", async () => {
  const expired = await makeToken({ expIn: -120 });
  const cookies = `__Host-tb-id=${expired}; __Host-tb-rt=rt-1`;
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new Error("aborted"))));
  const cases = {
    network: new TypeError("network"),
    "http 500": { status: 500, json: {} },
    "http 429": { status: 429, json: { __type: "TooManyRequestsException" } },
    "400 TooManyRequests": { status: 400, json: { __type: "TooManyRequestsException" } },
    "400 LimitExceeded": { status: 400, json: { __type: "LimitExceededException" } },
    "unknown type": { status: 400, json: { __type: "SomethingNewException" } },
    "no AuthenticationResult": { json: { ChallengeName: "X" } },
  };
  for (const [name, reply] of Object.entries(cases)) {
    assert.deepEqual(await run(cookies, cognito(reply)), { userId: null, setCookies: [] }, name);
  }
  assert.deepEqual(await run(cookies, hang, { timeoutMs: 20 }), { userId: null, setCookies: [] }, "timeout");
  assert.deepEqual(await run(cookies, cognito({}), { env: { ...PROD_ENV, COGNITO_CLIENT_SECRET: "" } }), { userId: null, setCookies: [] }, "missing config");
});

test("a refresh that fails for another reason is logged with its code", async () => {
  const log = silent();
  await run(`__Host-tb-id=${await makeToken({ expIn: -120 })}; __Host-tb-rt=rt-1`, cognito({ status: 429, json: { __type: "TooManyRequestsException" } }), { log });
  assert.deepEqual(log.calls, [{ name: "auth_refresh_failed", fields: { cause: "RATE_LIMITED" } }]);
});

test("refresh returns a token that does not verify: guest, cookies untouched, logged", async () => {
  const expired = await makeToken({ expIn: -120 });
  const f = cognito({ json: { AuthenticationResult: { IdToken: await makeToken({ aud: "other-client" }), AccessToken: "a" } } });
  const log = silent();
  const r = await run(`__Host-tb-id=${expired}; __Host-tb-rt=rt-1`, f, { log });
  assert.deepEqual(r, { userId: null, setCookies: [] });
  assert.ok(log.calls.some((c) => c.name === "auth_refresh_unverifiable"));
});

test("an INVALID ID token (forged, foreign key, wrong audience, access token, garbage) is never sent to Cognito: cookies cleared, zero calls", async () => {
  const forged = (await makeToken({ expIn: -120, sub: "victim" })).split(".");
  forged[2] = "AAAA" + forged[2].slice(4);
  const tokens = {
    "bad signature": forged.join("."),
    "foreign key": await makeToken({ expIn: -120, key: otherKeys.privateKey }),
    "wrong audience": await makeToken({ expIn: -120, aud: "other" }),
    "access token": await makeToken({ expIn: -120, claims: { token_use: "access" } }),
    garbage: "garbage",
  };
  for (const [name, token] of Object.entries(tokens)) {
    const f = cognito({ json: { AuthenticationResult: { IdToken: await makeToken(), AccessToken: "a" } } });
    const r = await run(`__Host-tb-id=${token}; __Host-tb-rt=rt-1`, f);
    assert.equal(r.userId, null, name);
    assert.equal(f.calls.length, 0, name);
    assert.equal(r.setCookies.length, 2, name);
    assert.ok(r.setCookies.every((c) => c.includes("Max-Age=0")), name);
  }
});

test("a refresh response carrying a new refresh token also sets the refresh cookie (rotation-ready)", async () => {
  const expired = await makeToken({ expIn: -120 });
  const fresh = await makeToken();
  const f = cognito({ json: { AuthenticationResult: { IdToken: fresh, AccessToken: "a", RefreshToken: "rt-NEW" } } });
  const r = await run(`theme=dark; __Host-tb-id=${expired}; __Host-tb-rt=rt-OLD`, f);
  assert.equal(r.userId, SUB);
  assert.equal(r.setCookies.length, 2);
  assert.ok(r.setCookies[0].startsWith(`__Host-tb-id=${fresh};`));
  assert.ok(r.setCookies[1].startsWith("__Host-tb-rt=rt-NEW;"));
  assert.equal(r.requestCookieHeader, `theme=dark; __Host-tb-id=${fresh}; __Host-tb-rt=rt-NEW`);
});

test("duplicate session cookies in the request header are all replaced or removed", async () => {
  const expired = await makeToken({ expIn: -120 });
  const fresh = await makeToken();
  const ok = cognito({ json: { AuthenticationResult: { IdToken: fresh, AccessToken: "a" } } });
  const r = await run(`__Host-tb-id=${expired}; a=1; __Host-tb-id=${expired}; __Host-tb-rt=rt-1`, ok);
  assert.equal(r.requestCookieHeader, `__Host-tb-id=${fresh}; a=1; __Host-tb-rt=rt-1`);
  const no = await run(`__Host-tb-id=${expired}; a=1; __Host-tb-id=x; __Host-tb-rt=rt-1; __Host-tb-rt=rt-2`, cognito(NOT_AUTHORIZED));
  assert.equal(no.requestCookieHeader, "a=1");
});

test("expired ID token and no refresh cookie: guest and the dead cookie is cleared, no Cognito call", async () => {
  const f = cognito({});
  const r = await run(`__Host-tb-id=${await makeToken({ expIn: -120 })}`, f);
  assert.equal(r.userId, null);
  assert.equal(f.calls.length, 0);
  assert.ok(r.setCookies.every((c) => c.includes("Max-Age=0")));
  assert.equal(r.requestCookieHeader, "");
});

test("a refresh cookie with no ID cookie cannot be refreshed (the username lives in the ID token): cleared, no call", async () => {
  const f = cognito({});
  const r = await run("__Host-tb-rt=rt-1", f);
  assert.equal(r.userId, null);
  assert.equal(r.setCookies.length, 2);
  assert.equal(f.calls.length, 0);
});

test("JWKS outage: guest for this request but the session cookies are left alone, and no refresh is attempted", async () => {
  const f = cognito({});
  const down = async () => { throw new TypeError("jwks unreachable"); };
  const r = await run(`__Host-tb-id=${await makeToken()}; __Host-tb-rt=rt-1`, f, { keyResolver: down });
  assert.deepEqual(r, { userId: null, setCookies: [] });
  assert.equal(f.calls.length, 0);
});

test("non-production names and cookies as a record", async () => {
  const fresh = await makeToken();
  const f = cognito({ json: { AuthenticationResult: { IdToken: fresh, AccessToken: "a" } } });
  const r = await refreshSession({ cookies: { "tb-id": await makeToken({ expIn: -9 }), "tb-rt": "rt-1" }, fetch: f, env: DEV_ENV, keyResolver, log: silent() });
  assert.equal(r.userId, SUB);
  assert.ok(r.setCookies[0].startsWith(`tb-id=${fresh};`));
  assert.ok(!r.setCookies[0].includes("Secure"));
});

// ─── revocation ───────────────────────────────────────────────────────────────
const memoryStore = () => {
  const data = new Map();
  return {
    data,
    sets: [],
    async get(k) { return data.has(k) ? data.get(k) : null; },
    async set(k, v, o) { data.set(k, v); this.sets.push({ k, v, o }); return "OK"; },
  };
};

test("revocation: markRevoked stores the revocation time under travalbee:revoked:<sub> with a 2 hour TTL", async () => {
  const store = memoryStore();
  const rev = createRevocation({ store, log: silent(), now: () => 1_700_000_000_900 });
  assert.equal(await rev.isRevoked("sub-1"), false);
  assert.equal(await rev.markRevoked("sub-1"), true);
  assert.deepEqual(store.sets, [{ k: "travalbee:revoked:sub-1", v: "1700000000", o: { ex: 7200 } }]);
  assert.equal(REVOKED_TTL_S, 7200);
  assert.equal(revokedKey("x"), "travalbee:revoked:x");
  assert.equal(await rev.isRevoked("sub-1"), true, "no iat: any marker counts");
  assert.equal(await rev.isRevoked("sub-2"), false);
});

test("revocation compares with the token's iat: issued before or at the marker is revoked, issued after is not", async () => {
  const store = memoryStore();
  const rev = createRevocation({ store, log: silent(), now: () => 1_700_000_000_000 });
  await rev.markRevoked("sub-1");
  assert.equal(await rev.isRevoked("sub-1", 1_699_999_000), true, "issued before sign-out-everywhere");
  assert.equal(await rev.isRevoked("sub-1", 1_700_000_000), true, "same second counts as before");
  assert.equal(await rev.isRevoked("sub-1", 1_700_000_001), false, "a fresh sign-in afterwards is not blocked");
  assert.equal(await rev.isRevoked("sub-1", 1_700_003_000), false);
  store.data.set("travalbee:revoked:sub-9", "garbage");
  assert.equal(await rev.isRevoked("sub-9", 1_700_003_000), true, "an unreadable marker is treated as revoked");
  store.data.set("travalbee:revoked:sub-8", 1_700_000_000); // Upstash may hand back a number
  assert.equal(await rev.isRevoked("sub-8", 1_699_999_999), true);
});

test("revocation fails OPEN on Redis errors and logs only once", async () => {
  const log = silent();
  const broken = { get: async () => { throw new Error("redis down"); }, set: async () => { throw new Error("redis down"); } };
  const rev = createRevocation({ store: broken, log });
  assert.equal(await rev.isRevoked("s", 1), false);
  assert.equal(await rev.isRevoked("s"), false);
  assert.equal(await rev.markRevoked("s"), false);
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0].name, "auth_revocation_unavailable");
});

test("revocation fails OPEN when Redis is not configured, and when it hangs", async () => {
  const log = silent();
  const none = createRevocation({ store: null, log });
  assert.equal(await none.isRevoked("s"), false);
  assert.equal(await none.markRevoked("s"), false);
  assert.equal(log.calls.length, 1);
  const hang = createRevocation({ store: { get: () => new Promise(() => {}), set: () => new Promise(() => {}) }, log: silent() });
  const started = Date.now();
  assert.equal(await hang.isRevoked("s"), false);
  assert.ok(Date.now() - started < 3000, "bounded by the 1 s timeout");
});
