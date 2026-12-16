// POST /api/account/password (src/lib/account/passwordHandler.ts) with fake Cognito, Redis and admin calls.
// Run: node --test scripts/test-account-password.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { handleChangePassword, hasPassword } from "../src/lib/account/passwordHandler.ts";
import { passwordNotice } from "../src/components/account/profileForm.ts";
import { createRevocation } from "../src/lib/auth/revocation.ts";
import { FIELD_MESSAGES } from "../src/lib/account/profileRules.ts";
import { PROD_ENV, SUB, post, json, logger, limiter, HIT, OUTAGE_CLOSED, cognitoError, setCookies } from "./test-auth-routes-helpers.mjs";

const OLD = "Old-Password-11";
const NEW = "New-Password-22";
const AUTH_TIME = 1_800_000_000;
const USER = { userId: SUB, email: "ada@example.com", emailVerified: true, provider: "password", cognitoUsername: SUB };

/**
 * `fail` maps a step (signIn1, signIn2, signIn3, change, globalSignOut) to an error. `lostReply` makes
 * ChangePassword apply the change and then fail, like a response that never arrives.
 */
function harness({ user = USER, fail = {}, lostReply = false, claimsSub = SUB, limit = limiter(), signInLimit = limiter() } = {}) {
  const calls = [];
  let password = OLD;
  let signIns = 0;
  const deps = {
    env: PROD_ENV,
    log: logger(),
    getUser: async () => user,
    limitPasswordChange: limit,
    limitSignInEmail: signInLimit,
    cognito: {
      signInWithPassword: async (p) => {
        const n = ++signIns;
        calls.push(["signIn", p.password]);
        if (fail[`signIn${n}`]) throw fail[`signIn${n}`];
        if (p.password !== password) throw cognitoError("INVALID_CREDENTIALS");
        return { idToken: `id-${n}`, accessToken: `access-${n}`, refreshToken: `refresh-${n}`, expiresIn: 3600 };
      },
      changePassword: async (p) => {
        calls.push(["change", p]);
        if (fail.change && !lostReply) throw fail.change;
        password = p.proposedPassword;
        if (fail.change) throw fail.change;
      },
    },
    verifyIdToken: async () => ({ sub: claimsSub, auth_time: AUTH_TIME }),
    adminUserGlobalSignOut: async (u) => { calls.push(["globalSignOut", u]); if (fail.globalSignOut) throw fail.globalSignOut; },
    markRevoked: async (sub, at) => { calls.push(["revoke", sub, at]); return true; },
  };
  const names = () => calls.map((c) => c[0]);
  return { deps, calls, names };
}

const body = (over = {}) => ({ currentPassword: OLD, newPassword: NEW, ...over });
const change = (h, payload = body(), opts) => handleChangePassword(post("/api/account/password", payload, opts), h.deps);
const cleared = (cookies) => cookies.length === 2 && cookies.every((c) => /Max-Age=0/.test(c));

test("success: current password proven, changed, all sessions ended, signed in again, older tokens revoked", async () => {
  const h = harness();
  const res = await change(h);
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { ok: true, otherSessionsEnded: true, signedOut: false });
  assert.match(res.headers.get("cache-control"), /no-store/);
  assert.deepEqual(h.calls, [
    ["signIn", OLD],
    ["change", { accessToken: "access-1", previousPassword: OLD, proposedPassword: NEW }],
    ["globalSignOut", SUB],
    ["signIn", NEW],
    ["revoke", SUB, AUTH_TIME - 1],
  ]);
  assert.deepEqual(setCookies(res).map((c) => c.split(";")[0]), ["__Host-tb-id=id-2", "__Host-tb-rt=refresh-2"]);
});

test("the revocation mark refuses tokens from before the new sign-in and accepts the new one", async () => {
  const data = new Map();
  const revocation = createRevocation({ store: { get: async (k) => data.get(k) ?? null, set: async (k, v) => data.set(k, v) } });
  await revocation.markRevoked(SUB, AUTH_TIME - 1);
  assert.equal(await revocation.isRevoked(SUB, AUTH_TIME - 1), true);
  assert.equal(await revocation.isRevoked(SUB, AUTH_TIME - 500), true);
  assert.equal(await revocation.isRevoked(SUB, AUTH_TIME), false);
});

test("Google-only accounts are refused; a linked account (provider google, its own username) may change it", async () => {
  assert.equal(hasPassword("Google_123"), false);
  assert.equal(hasPassword("google_123"), false);
  assert.equal(hasPassword(SUB), true);

  const google = harness({ user: { ...USER, provider: "google", cognitoUsername: "Google_123" } });
  const refused = await change(google);
  assert.equal(refused.status, 409);
  assert.equal((await json(refused)).code, "ACCOUNT_USES_GOOGLE");
  assert.deepEqual(google.calls, []);

  const linked = harness({ user: { ...USER, provider: "google" } });
  assert.equal((await change(linked)).status, 200);
});

test("CSRF and signed out: nothing is called", async () => {
  for (const headers of [{ origin: "https://evil.example" }, { origin: null }, { "content-type": "text/plain" }]) {
    const h = harness();
    assert.equal((await change(h, body(), { headers })).status, 403);
    assert.deepEqual(h.calls, []);
  }
  const h = harness({ user: null });
  const res = await change(h);
  assert.equal(res.status, 401);
  assert.equal((await json(res)).code, "REAUTH_REQUIRED");
  assert.deepEqual(h.calls, []);
});

test("new password: the pool rule, at most 128, and different from the current one", async () => {
  for (const [newPassword, message] of [
    ["Short1a", FIELD_MESSAGES.newPasswordRule],
    ["nouppercase-123", FIELD_MESSAGES.newPasswordRule],
    ["NOLOWERCASE-123", FIELD_MESSAGES.newPasswordRule],
    ["No-Digits-Here", FIELD_MESSAGES.newPasswordRule],
    [`Aa1${"x".repeat(126)}`, FIELD_MESSAGES.newPasswordRule],
    [OLD, FIELD_MESSAGES.newPasswordSame],
  ]) {
    const h = harness();
    const res = await change(h, body({ newPassword }));
    assert.equal(res.status, 400, newPassword.slice(0, 20));
    assert.deepEqual((await json(res)).fields, { newPassword: message });
    assert.deepEqual(h.calls, []);
  }
  assert.equal((await change(harness(), body({ newPassword: `Aa1${"x".repeat(125)}` }))).status, 200);
});

test("wrong current password: 401 and nothing is changed or signed out", async () => {
  const h = harness();
  const res = await change(h, body({ currentPassword: "Wrong-Password-9" }));
  assert.equal(res.status, 401);
  assert.equal((await json(res)).code, "INVALID_CREDENTIALS");
  assert.deepEqual(h.names(), ["signIn"]);
  assert.deepEqual(setCookies(res), []);
});

test("a token for a different user changes nothing", async () => {
  const h = harness({ claimsSub: "99999999-9999-9999-9999-999999999999" });
  const res = await change(h);
  assert.equal(res.status, 503);
  assert.deepEqual(h.names(), ["signIn"]);
});

test("limits: per user (fails closed) and the sign-in email budget, both before Cognito", async () => {
  for (const [over, status] of [[{ limit: limiter(HIT) }, 429], [{ limit: limiter(OUTAGE_CLOSED) }, 503], [{ signInLimit: limiter(HIT) }, 429]]) {
    const h = harness(over);
    assert.equal((await change(h)).status, status);
    assert.deepEqual(h.calls, []);
  }
  const h = harness();
  await change(h);
  assert.deepEqual(h.deps.limitPasswordChange.keys, [SUB]);
  assert.deepEqual(h.deps.limitSignInEmail.keys, ["ada@example.com"]);
});

test("Cognito refusing the change is reported and nothing else happens", async () => {
  for (const [code, status, expected] of [["INVALID_PASSWORD", 400, "INVALID_PASSWORD"], ["RATE_LIMITED", 429, "RATE_LIMITED"], ["UNKNOWN", 503, "UNAVAILABLE"]]) {
    const h = harness({ fail: { change: cognitoError(code) } });
    const res = await change(h);
    assert.equal(res.status, status, code);
    assert.equal((await json(res)).code, expected);
    assert.deepEqual(h.names(), ["signIn", "change"]);
    assert.deepEqual(setCookies(res), []);
  }
});

test("no answer to the change: success if the new password now works, failure if it does not", async () => {
  const applied = harness({ fail: { change: cognitoError("UNAVAILABLE") }, lostReply: true });
  const ok = await change(applied);
  assert.equal(ok.status, 200);
  assert.equal((await json(ok)).signedOut, false);
  assert.deepEqual(applied.names(), ["signIn", "change", "signIn", "globalSignOut", "signIn", "revoke"]);
  assert.match(setCookies(ok)[0], /^__Host-tb-id=id-3;/, "a sign-in made after the global sign-out, not the probe");

  const lost = harness({ fail: { change: cognitoError("UNAVAILABLE") } });
  const res = await change(lost);
  assert.equal(res.status, 503);
  assert.deepEqual(lost.names(), ["signIn", "change", "signIn"]);
});

test("no answer to the change and the probe cannot tell: sessions ended, signed out, flagged uncertain", async () => {
  for (const [probe, globalSignOut] of [["UNAVAILABLE", null], ["RATE_LIMITED", null], ["UNKNOWN", new Error("iam")]]) {
    const h = harness({ fail: { change: cognitoError("UNAVAILABLE"), signIn2: cognitoError(probe), globalSignOut }, lostReply: true });
    const res = await change(h);
    assert.equal(res.status, 200, probe);
    assert.deepEqual(await json(res), { ok: true, otherSessionsEnded: !globalSignOut, signedOut: true, uncertain: true });
    assert.deepEqual(h.names(), ["signIn", "change", "signIn", "globalSignOut", "revoke"]);
    assert.deepEqual(h.calls.at(-1), ["revoke", SUB, undefined]);
    assert.ok(cleared(setCookies(res)));
  }
});

test("the notice says what happened and what to do", () => {
  const unsure = passwordNotice({ signedOut: true, uncertain: true, otherSessionsEnded: true });
  assert.equal(unsure.description, "We could not confirm the change. Sign in with your new password; if that fails, use your previous one.");
  assert.notEqual(unsure.title, "Password Updated");
  const others = "Other devices could not be signed out. After signing in, use Sign out of all devices.";
  for (const result of [{ signedOut: true, otherSessionsEnded: false }, { signedOut: true, uncertain: true, otherSessionsEnded: false }]) {
    assert.ok(passwordNotice(result).description.endsWith(others));
    assert.equal(passwordNotice(result).warning, true);
  }
  assert.doesNotMatch(passwordNotice({ signedOut: true, otherSessionsEnded: true }).description, /could not/);
  assert.match(passwordNotice({ signedOut: false, otherSessionsEnded: false }).description, /Sign out of all devices below/);
  assert.equal(passwordNotice({ signedOut: false, otherSessionsEnded: true }).warning, false);
});

test("global sign-out failing: still success, flagged, with fresh cookies and the older tokens revoked", async () => {
  const h = harness({ fail: { globalSignOut: new Error("iam") } });
  const res = await change(h);
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { ok: true, otherSessionsEnded: false, signedOut: false });
  assert.equal(setCookies(res).length, 2);
  assert.deepEqual(h.calls.at(-1), ["revoke", SUB, AUTH_TIME - 1]);
});

test("signing in again failing: still success, cookies cleared, every token revoked", async () => {
  const h = harness({ fail: { signIn2: cognitoError("UNAVAILABLE") } });
  const res = await change(h);
  assert.equal(res.status, 200);
  assert.deepEqual(await json(res), { ok: true, otherSessionsEnded: true, signedOut: true });
  assert.ok(cleared(setCookies(res)));
  assert.deepEqual(h.calls.at(-1), ["revoke", SUB, undefined], "as of now");
});

test("no password, email or token reaches the log or an error response", async () => {
  const leak = new Error(`${OLD} ${NEW} ada@example.com access-1`);
  const runs = [
    harness({ fail: { change: leak } }),
    harness({ fail: { globalSignOut: leak, signIn2: leak } }),
    harness({ fail: { signIn1: cognitoError("UNAVAILABLE") } }),
  ];
  for (const h of runs) {
    const res = await change(h);
    const text = h.deps.log.text() + JSON.stringify(await json(res));
    assert.ok(h.deps.log.calls.length > 0);
    for (const secret of [OLD, NEW, "ada@example.com", "access-1", "refresh-1"]) assert.ok(!text.includes(secret), secret);
  }
});
