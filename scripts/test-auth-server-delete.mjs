// POST /api/account/delete handler (src/lib/account/deleteAccountHandler.ts) with fake dependencies:
// no Cognito, Redis or database. Run: node --test scripts/test-auth-server-delete.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { handleDeleteAccount, REAUTH_MAX_AGE_S } from "../src/lib/account/deleteAccountHandler.ts";
import { deleteUserDataWith } from "../src/lib/accountDeletionCore.ts";
import { PROD_ENV } from "./auth-test-helpers.mjs";

const NOW = 1_800_000_000_000;
const nowS = NOW / 1000;
const SUB = "11111111-2222-3333-4444-555555555555";

const PASSWORD_USER = { userId: SUB, email: "ada@example.com", emailVerified: true, provider: "password", cognitoUsername: SUB, authTime: nowS - 86400 };
const GOOGLE_USER = { userId: SUB, email: "ada@example.com", emailVerified: true, provider: "google", cognitoUsername: "Google_123", authTime: nowS - 60 };

function request({ origin = "https://travalbee.com", contentType = "application/json", body = { password: "correct-horse" } } = {}) {
  const headers = {};
  if (origin) headers.origin = origin;
  if (contentType) headers["content-type"] = contentType;
  return new Request("https://travalbee.com/api/account/delete", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

function harness({ user = PASSWORD_USER, limit = { allowed: true, unavailable: false }, signIn, deleteData, adminDelete, revoke } = {}) {
  const calls = [];
  const logs = [];
  const deps = {
    env: PROD_ENV,
    now: () => NOW,
    log: (name, fields) => logs.push({ name, fields }),
    getUser: async () => { calls.push("getUser"); return user; },
    limitSignInEmail: async (email) => { calls.push(["limit", email]); return limit; },
    signInWithPassword: async (p) => {
      calls.push(["signIn", p.email]);
      if (signIn) return signIn(p);
      if (p.password !== "correct-horse") throw Object.assign(new Error("x"), { code: "INVALID_CREDENTIALS" });
      return {};
    },
    deleteUserData: async (id, email) => { calls.push(["deleteData", id, email]); if (deleteData) return deleteData(); },
    adminDeleteUser: async (u) => { calls.push(["adminDelete", u]); if (adminDelete) return adminDelete(); },
    markRevoked: async (sub) => { calls.push(["revoke", sub]); return revoke ? revoke() : true; },
  };
  const names = () => calls.map((c) => (Array.isArray(c) ? c[0] : c));
  return { deps, calls, logs, names };
}

const body = (res) => res.json();
const setCookies = (res) => res.headers.getSetCookie();

test("CSRF: wrong content type or origin is refused before anything else runs", async () => {
  for (const [opts, status] of [[{ origin: "https://evil.example" }, 403], [{ origin: null }, 403], [{ contentType: "text/plain" }, 415]]) {
    const h = harness();
    const res = await handleDeleteAccount(request(opts), h.deps);
    assert.equal(res.status, status);
    const json = await body(res);
    assert.equal(json.ok, false);
    assert.equal(json.code, "CSRF");
    assert.deepEqual(h.calls, [], "no session lookup, no deletion");
  }
});

test("unauthenticated: 401 REAUTH_REQUIRED and nothing is touched", async () => {
  const h = harness({ user: null });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 401);
  assert.equal((await body(res)).code, "REAUTH_REQUIRED");
  assert.deepEqual(h.names(), ["getUser"]);
  assert.deepEqual(setCookies(res), []);
});

test("password user: wrong password is 401 INVALID_CREDENTIALS and deletes nothing", async () => {
  const h = harness();
  const res = await handleDeleteAccount(request({ body: { password: "nope" } }), h.deps);
  assert.equal(res.status, 401);
  assert.equal((await body(res)).code, "INVALID_CREDENTIALS");
  assert.deepEqual(h.names(), ["getUser", "limit", "signIn"]);
  assert.deepEqual(setCookies(res), []);
});

test("password user: missing, empty, non-string or oversized password is 400 BAD_REQUEST", async () => {
  for (const b of [{}, { password: "" }, { password: 42 }, { password: "x".repeat(257) }, "not json", "null"]) {
    const h = harness();
    const res = await handleDeleteAccount(request({ body: b }), h.deps);
    assert.equal(res.status, 400, JSON.stringify(b).slice(0, 30));
    assert.equal((await body(res)).code, "BAD_REQUEST");
    assert.ok(!h.names().includes("deleteData"));
  }
});

test("password user: rate limited per email before Cognito is asked, 429 RATE_LIMITED", async () => {
  const h = harness({ limit: { allowed: false, unavailable: false } });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 429);
  assert.equal((await body(res)).code, "RATE_LIMITED");
  assert.deepEqual(h.names(), ["getUser", "limit"], "Cognito not called, so the limit protects the password check");
});

test("password user: limiter outage fails open (the password check still runs)", async () => {
  const h = harness({ limit: { allowed: true, unavailable: true } });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 200);
});

test("password user: Cognito throttling maps to 429, an outage to 503 UNAVAILABLE, neither deletes", async () => {
  for (const [code, status, expected] of [["RATE_LIMITED", 429, "RATE_LIMITED"], ["UNAVAILABLE", 503, "UNAVAILABLE"], ["UNKNOWN", 503, "UNAVAILABLE"]]) {
    const h = harness({ signIn: () => { throw Object.assign(new Error("x"), { code }); } });
    const res = await handleDeleteAccount(request(), h.deps);
    assert.equal(res.status, status, code);
    assert.equal((await body(res)).code, expected);
    assert.ok(!h.names().includes("deleteData"));
  }
});

test("Google user: sign-in older than 5 minutes (or without auth_time) is 401 REAUTH_REQUIRED", async () => {
  for (const authTime of [nowS - REAUTH_MAX_AGE_S - 1, nowS - 86400, undefined]) {
    const h = harness({ user: { ...GOOGLE_USER, authTime } });
    const res = await handleDeleteAccount(request({ body: {} }), h.deps);
    assert.equal(res.status, 401);
    assert.equal((await body(res)).code, "REAUTH_REQUIRED");
    assert.deepEqual(h.names(), ["getUser"], "no password flow for Google users, nothing deleted");
  }
});

test("Google user: a sign-in within 5 minutes may delete, with no password and no Cognito sign-in", async () => {
  const h = harness({ user: { ...GOOGLE_USER, authTime: nowS - REAUTH_MAX_AGE_S } });
  const res = await handleDeleteAccount(request({ body: {} }), h.deps);
  assert.equal(res.status, 200);
  assert.deepEqual(h.names(), ["getUser", "deleteData", "adminDelete", "revoke"]);
  assert.deepEqual(h.calls[2], ["adminDelete", "Google_123"], "the pool username, not the sub, for federated users");
});

test("success: steps run in order, the response is {ok:true} and both session cookies are cleared", async () => {
  const h = harness();
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 200);
  assert.deepEqual(await body(res), { ok: true });
  assert.deepEqual(h.names(), ["getUser", "limit", "signIn", "deleteData", "adminDelete", "revoke"]);
  assert.deepEqual(h.calls[3], ["deleteData", SUB, "ada@example.com"]);
  assert.deepEqual(h.calls[5], ["revoke", SUB]);
  const cookies = setCookies(res);
  assert.equal(cookies.length, 2);
  assert.ok(cookies.some((c) => c.startsWith("__Host-tb-id=;") && c.includes("Max-Age=0")));
  assert.ok(cookies.some((c) => c.startsWith("__Host-tb-rt=;") && c.includes("Max-Age=0")));
  assert.equal(res.headers.get("cache-control"), "no-store");
});

test("data deletion failure: 503 UNAVAILABLE, Cognito untouched, cookies kept", async () => {
  const h = harness({ deleteData: () => { throw new Error("db down"); } });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 503);
  assert.equal((await body(res)).code, "UNAVAILABLE");
  assert.ok(!h.names().includes("adminDelete"));
  assert.ok(!h.names().includes("revoke"));
  assert.deepEqual(setCookies(res), []);
});

test("Cognito failure after data deletion is retryable: not ok, cookies kept, then a retry succeeds", async () => {
  let fail = true;
  const h = harness({ adminDelete: () => { if (fail) throw Object.assign(new Error("boom"), { name: "InternalErrorException" }); } });
  const first = await handleDeleteAccount(request(), h.deps);
  assert.equal(first.status, 503);
  const json = await body(first);
  assert.equal(json.ok, false);
  assert.equal(json.code, "UNAVAILABLE");
  assert.deepEqual(setCookies(first), [], "the session survives so the user can retry");
  assert.ok(!h.names().includes("revoke"));
  assert.deepEqual(h.logs.map((l) => [l.name, l.fields.cause]), [["account_delete_cognito_failed", "InternalErrorException"]]);

  fail = false;
  const second = await handleDeleteAccount(request(), h.deps);
  assert.equal(second.status, 200);
  assert.deepEqual(await body(second), { ok: true });
  assert.equal(setCookies(second).length, 2);
});

test("retry after the Cognito user is already gone (UserNotFoundException) counts as done", async () => {
  const h = harness({ adminDelete: () => { throw Object.assign(new Error("gone"), { name: "UserNotFoundException" }); } });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 200);
  assert.equal(setCookies(res).length, 2);
  assert.deepEqual(h.logs, []);
});

test("Redis failure when marking revoked does not fail the deletion", async () => {
  for (const revoke of [() => false, () => { throw new Error("redis"); }]) {
    const h = harness({ revoke });
    const res = await handleDeleteAccount(request(), h.deps);
    assert.equal(res.status, 200);
    assert.equal(setCookies(res).length, 2);
  }
});

test("nothing sensitive reaches the log or the response", async () => {
  const h = harness({ adminDelete: () => { throw new Error("ada@example.com correct-horse"); } });
  const res = await handleDeleteAccount(request(), h.deps);
  const text = JSON.stringify(h.logs) + JSON.stringify(await body(res));
  assert.ok(!text.includes("ada@example.com") && !text.includes("correct-horse"));
});

test("a refused deletion (production, no pepper) is 503 UNAVAILABLE and touches nothing else", async () => {
  const refusal = Object.assign(new Error("Account deletion refused: no tombstone key"), { code: "UNAVAILABLE" });
  const h = harness({ deleteData: () => { throw refusal; } });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 503);
  assert.equal((await body(res)).code, "UNAVAILABLE");
  assert.ok(!h.names().includes("adminDelete") && !h.names().includes("revoke"));
  assert.deepEqual(setCookies(res), []);
});

test("the body is read with the bounded reader: a valid password inside a body over 4 KB is refused before any sign-in", async () => {
  const padded = { password: "correct-horse", pad: "x".repeat(5000) };
  const h = harness();
  const res = await handleDeleteAccount(request({ body: padded }), h.deps);
  assert.equal(res.status, 400);
  assert.equal((await body(res)).code, "BAD_REQUEST");
  assert.ok(!h.names().includes("signIn"));
  // a lying small Content-Length is not enough either: the stream itself is capped
  const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(JSON.stringify(padded))); c.close(); } });
  const h2 = harness();
  const req = new Request("https://travalbee.com/api/account/delete", { method: "POST", headers: { origin: "https://travalbee.com", "content-type": "application/json", "content-length": "20" }, body: stream, duplex: "half" });
  assert.equal((await handleDeleteAccount(req, h2.deps)).status, 400);
  assert.ok(!h2.names().includes("signIn"));
  // and a normal body still works
  assert.equal((await handleDeleteAccount(request(), harness().deps)).status, 200);
});

// ─── account details (AccountProfile) ─────────────────────────────────────────

/** The real data step behind the handler, with a fake database and Stripe. */
function withData({ profileError, stripeError, noTombstone = false } = {}) {
  const steps = [];
  const data = {
    prisma: {
      userProfile: { findUnique: async () => ({ stripeCustomerId: "cus_1" }) },
      deleteInTransaction: async () => { steps.push("transaction"); },
    },
    deleteAccountProfile: async (userId) => {
      steps.push(`profile:${userId}`);
      if (profileError) throw profileError;
    },
    stripeConfigured: () => true,
    stripe: {
      subscriptions: {
        list: async () => { steps.push("stripe"); if (stripeError) throw stripeError; return { data: [] }; },
        cancel: async () => {},
      },
    },
    blockingStatuses: [],
    tombstoneKey: async () => (noTombstone ? null : "tomb:x"),
    strict: () => true,
    log: () => {},
  };
  const h = harness();
  h.deps.deleteUserData = (id, email) => deleteUserDataWith(data, id, email);
  return { ...h, steps };
}

test("deletion removes the account details, after Stripe and before the other rows", async () => {
  const h = withData();
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 200);
  assert.deepEqual(h.steps, ["stripe", `profile:${SUB}`, "transaction"]);
});

test("deletion tolerates a missing AccountProfile table (P2021)", async () => {
  const h = withData({ profileError: Object.assign(new Error("no table"), { code: "P2021" }) });
  const res = await handleDeleteAccount(request(), h.deps);
  assert.equal(res.status, 200);
  assert.ok(h.steps.includes("transaction") && h.names().includes("adminDelete"));
});

test("any other failure removing the details aborts the deletion, so it can be retried", async () => {
  for (const code of ["P1001", "P2022", undefined]) {
    const h = withData({ profileError: Object.assign(new Error("boom"), { code }) });
    const res = await handleDeleteAccount(request(), h.deps);
    assert.equal(res.status, 503, String(code));
    assert.ok(!h.steps.includes("transaction") && !h.names().includes("adminDelete"));
  }
});

test("a refused deletion or a Stripe failure leaves the account details alone", async () => {
  for (const options of [{ noTombstone: true }, { stripeError: new Error("stripe down") }]) {
    const h = withData(options);
    assert.equal((await handleDeleteAccount(request(), h.deps)).status, 503);
    assert.ok(!h.steps.some((s) => s.startsWith("profile:")));
  }
});

test("the real wiring deletes the AccountProfile row by user id, outside the transaction", () => {
  const src = readFileSync(new URL("../src/lib/accountDeletion.ts", import.meta.url), "utf8");
  assert.match(src, /deleteAccountProfile: \(id\) => prisma\.accountProfile\.deleteMany\(\{ where: \{ userId: id \} \}\)/);
  assert.doesNotMatch(src.match(/\$transaction\(\[([\s\S]*?)\]\)/)[1], /accountProfile/);
});
