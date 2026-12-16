// Server-side swap, part 1: free-credit tombstone, account-data deletion and the save-token key.
// Prisma is a fake. Run: node --test scripts/test-auth-server-credits.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { freeCreditsRemaining, tombstoneKeyForEmail, resetTombstoneWarning } from "../src/lib/freeCredits.ts";
import { FREE_TRIPS } from "../src/lib/plans.ts";
import { deleteUserDataWith, DeletionRefusedError } from "../src/lib/accountDeletionCore.ts";
import { tombstoneKey } from "../src/lib/auth/emailKey.ts";

const PEPPER = "test-pepper";
const ENV = { EMAIL_HASH_PEPPER: PEPPER };
const DAY = 24 * 60 * 60 * 1000;

/** A CostLog table that evaluates the where clause freeCreditsRemaining builds. */
function fakeDb(rows) {
  return {
    costLog: {
      async count({ where }) {
        const ids = typeof where.userId === "string" ? [where.userId] : where.userId.in;
        const charged = where.OR.map((c) => c.chargedTo);
        return rows.filter((r) => ids.includes(r.userId) && r.createdAt >= where.createdAt.gte && r.success === where.success && charged.includes(r.chargedTo)).length;
      },
    },
  };
}
const row = (userId, ageDays = 1, success = true, chargedTo = null) => ({ userId, createdAt: new Date(Date.now() - ageDays * DAY), success, chargedTo });

test("freeCreditsRemaining counts only the user's own free and legacy rows", async () => {
  const db = fakeDb([row("u1"), row("u1", 1, true, "free"), row("u1", 1, true, "pass"), row("u1", 1, true, "subscription"), row("u1", 40), row("u1", 1, false), row("other")]);
  assert.equal(await freeCreditsRemaining(db, "u1", 3), FREE_TRIPS + 3 - 2);
  assert.equal(await freeCreditsRemaining(fakeDb([]), "u1", 0), FREE_TRIPS);
});

test("re-signup after deletion with the same (normalised) email does not regain the free trip", async () => {
  const oldTomb = await tombstoneKey("Ada.Lovelace+a@gmail.com", PEPPER);
  // The deleted account used its trip; its rows were re-keyed to the tombstone.
  const db = fakeDb([row(oldTomb)]);
  const newKey = await tombstoneKeyForEmail("adalovelace@googlemail.com", { env: ENV });
  assert.equal(newKey, oldTomb);
  assert.equal(await freeCreditsRemaining(db, "brand-new-sub", 0, newKey), 0);
  // Without the tombstone the reset would work, so the test would catch a caller that forgets it.
  assert.equal(await freeCreditsRemaining(db, "brand-new-sub", 0), FREE_TRIPS);
});

test("a different email does not inherit someone else's tombstone", async () => {
  const oldTomb = await tombstoneKey("ada@example.com", PEPPER);
  const db = fakeDb(Array.from({ length: 5 }, () => row(oldTomb)));
  const other = await tombstoneKeyForEmail("bob@example.com", { env: ENV });
  assert.notEqual(other, oldTomb);
  assert.equal(await freeCreditsRemaining(db, "sub-2", 0, other), FREE_TRIPS);
});

test("tombstone rows older than the 30-day window and failed rows do not count", async () => {
  const tomb = await tombstoneKey("ada@example.com", PEPPER);
  const db = fakeDb([row(tomb, 31), row(tomb, 1, false), row(tomb, 2)]);
  assert.equal(await freeCreditsRemaining(db, "s", 1, tomb), FREE_TRIPS);
});

test("bonus trips still add on top, and the balance never goes below zero", async () => {
  const tomb = await tombstoneKey("ada@example.com", PEPPER);
  const db = fakeDb(Array.from({ length: 3 }, () => row(tomb)));
  assert.equal(await freeCreditsRemaining(db, "s", 3, tomb), 1);
  assert.equal(await freeCreditsRemaining(db, "s", 0, tomb), 0);
});

test("missing pepper or email degrades gracefully: null key, one warning, no throw", async () => {
  resetTombstoneWarning();
  const logs = [];
  const log = (name, fields) => logs.push({ name, fields });
  const errorLog = () => {};
  assert.equal(await tombstoneKeyForEmail("ada@example.com", { env: {}, log, errorLog }), null);
  assert.equal(await tombstoneKeyForEmail("ada@example.com", { env: { EMAIL_HASH_PEPPER: "  " }, log, errorLog }), null);
  assert.equal(await tombstoneKeyForEmail("ada@example.com", { env: { EMAIL_HASH_PEPPER: "PLACEHOLDER-set-me" }, log, errorLog }), null, "the Terraform placeholder is not a pepper");
  assert.equal(logs.length, 1, "logged once");
  assert.equal(logs[0].name, "credits_tombstone_unavailable");
  assert.ok(!JSON.stringify(logs).includes("ada@example.com"), "no email in the log");
  assert.equal(await tombstoneKeyForEmail("", { env: ENV, log }), null);
  assert.equal(await tombstoneKeyForEmail(undefined, { env: ENV, log }), null);
  assert.equal(await tombstoneKeyForEmail(null, { env: ENV, log }), null);
  // The count still works with a null key (own rows only).
  assert.equal(await freeCreditsRemaining(fakeDb([row("u")]), "u", 0, null), FREE_TRIPS - 1);
});

test("missing pepper in production is an ERROR-level auth_pepper_missing event; in development it is not", async () => {
  resetTombstoneWarning();
  const errors = [];
  const errorLog = (name, fields) => errors.push({ name, fields });
  const log = () => {};
  await tombstoneKeyForEmail("ada@example.com", { env: { NODE_ENV: "production" }, log, errorLog });
  assert.deepEqual(errors, [{ name: "auth_pepper_missing", fields: { cause: "credits" } }]);
  errors.length = 0;
  await tombstoneKeyForEmail("ada@example.com", { env: { NODE_ENV: "development" }, log, errorLog });
  assert.deepEqual(errors, []);
  await tombstoneKeyForEmail("ada@example.com", { env: { NODE_ENV: "production", EMAIL_HASH_PEPPER: "a-real-pepper" }, log, errorLog });
  assert.deepEqual(errors, [], "nothing to report with a pepper");
  resetTombstoneWarning();
});

// ── deleteUserData ─────────────────────────────────────────────────────────────

function deletionHarness({ stripeKey = true, customer = "cus_1", subs = [], tombstone = "tomb:abc", failTx = 0, strict = false } = {}) {
  const calls = [];
  const logs = [];
  const state = { trips: ["t1", "t2"], profile: true, logs: [{ userId: "u1" }, { userId: "u1" }, { userId: "other" }] };
  let txFailures = failTx;
  const deps = {
    prisma: {
      userProfile: { findUnique: async () => (state.profile ? { stripeCustomerId: customer } : null) },
      deleteInTransaction: async (userId, owner) => {
        calls.push(["tx", userId, owner]);
        if (txFailures-- > 0) throw new Error("db down");
        state.trips = [];
        state.profile = false;
        for (const l of state.logs) if (l.userId === userId) l.userId = owner;
      },
    },
    deleteAccountProfile: async () => {},
    stripeConfigured: () => stripeKey,
    stripe: { subscriptions: { list: async () => ({ data: subs }), cancel: async (id) => { calls.push(["cancel", id]); } } },
    blockingStatuses: ["active", "past_due"],
    tombstoneKey: async (email) => (email ? tombstone : null),
    strict: () => strict,
    log: (name, fields) => logs.push({ name, fields }),
  };
  return { deps, calls, state, logs };
}

test("deleteUserData: trips and profile go, cost logs are re-keyed to the tombstone", async () => {
  const h = deletionHarness();
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  assert.deepEqual(h.calls, [["tx", "u1", "tomb:abc"]]);
  assert.deepEqual(h.state.trips, []);
  assert.deepEqual(h.state.logs.map((l) => l.userId), ["tomb:abc", "tomb:abc", "other"]);
});

test("deleteUserData: without an email (or pepper) the cost logs are detached as before", async () => {
  const h = deletionHarness();
  await deleteUserDataWith(h.deps, "u1", undefined);
  assert.deepEqual(h.calls, [["tx", "u1", null]]);
  assert.deepEqual(h.state.logs.map((l) => l.userId), [null, null, "other"]);
});

test("production + email + no pepper: deletion is REFUSED (retryable UNAVAILABLE), nothing is touched, error logged", async () => {
  const h = deletionHarness({ strict: true, tombstone: null, subs: [{ id: "sub_a", status: "active" }] });
  const err = await deleteUserDataWith(h.deps, "u1", "ada@example.com").catch((e) => e);
  assert.ok(err instanceof DeletionRefusedError);
  assert.equal(err.code, "UNAVAILABLE");
  assert.deepEqual(h.calls, [], "no Stripe cancellation, no transaction");
  assert.deepEqual(h.state.logs.map((l) => l.userId), ["u1", "u1", "other"], "cost logs untouched");
  assert.deepEqual(h.state.trips, ["t1", "t2"]);
  assert.deepEqual(h.logs, [{ name: "auth_pepper_missing", fields: { cause: "account_delete" } }]);
  assert.ok(!JSON.stringify(h.logs).includes("ada@"));
});

test("no pepper but also no email, or not in production: deletion proceeds and detaches as before", async () => {
  const noEmail = deletionHarness({ strict: true, tombstone: null });
  await deleteUserDataWith(noEmail.deps, "u1", undefined);
  assert.deepEqual(noEmail.calls, [["tx", "u1", null]]);
  const blank = deletionHarness({ strict: true, tombstone: null });
  await deleteUserDataWith(blank.deps, "u1", "   ");
  assert.deepEqual(blank.calls, [["tx", "u1", null]]);
  const dev = deletionHarness({ strict: false, tombstone: null });
  await deleteUserDataWith(dev.deps, "u1", "ada@example.com");
  assert.deepEqual(dev.calls, [["tx", "u1", null]]);
  assert.deepEqual(dev.logs, []);
});

test("production with a pepper still deletes and re-keys", async () => {
  const h = deletionHarness({ strict: true });
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  assert.deepEqual(h.calls, [["tx", "u1", "tomb:abc"]]);
});

test("deleteUserData is idempotent: a repeat call is harmless and keeps the tombstone", async () => {
  const h = deletionHarness();
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  assert.deepEqual(h.state.logs.map((l) => l.userId), ["tomb:abc", "tomb:abc", "other"]);
  assert.equal(h.state.profile, false);
});

test("deleteUserData: a failed transaction can be retried to completion", async () => {
  const h = deletionHarness({ failTx: 1 });
  await assert.rejects(deleteUserDataWith(h.deps, "u1", "ada@example.com"), /db down/);
  assert.deepEqual(h.state.logs.map((l) => l.userId), ["u1", "u1", "other"], "nothing half-applied");
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  assert.deepEqual(h.state.logs.map((l) => l.userId), ["tomb:abc", "tomb:abc", "other"]);
});

test("deleteUserData: live Stripe subscriptions are cancelled, finished ones are not", async () => {
  const h = deletionHarness({ subs: [{ id: "sub_a", status: "active" }, { id: "sub_b", status: "canceled" }, { id: "sub_c", status: "past_due" }] });
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  assert.deepEqual(h.calls.filter((c) => c[0] === "cancel"), [["cancel", "sub_a"], ["cancel", "sub_c"]]);
  assert.equal(h.calls.at(-1)[0], "tx", "data is deleted after the cancellations");
});

test("deleteUserData: Stripe not configured (paused) is never called and does not block deletion", async () => {
  const h = deletionHarness({ stripeKey: false, subs: [{ id: "sub_a", status: "active" }] });
  await deleteUserDataWith(h.deps, "u1", "ada@example.com");
  assert.deepEqual(h.calls, [["tx", "u1", "tomb:abc"]]);
});

// ── save token ────────────────────────────────────────────────────────────────

test("saveToken: signs with ITINERARY_SIGNING_SECRET only, never derives a key from another secret", async () => {
  const { createSaveToken, readSaveToken } = await import("../src/lib/saveToken.ts");
  const itinerary = { destination: "Lisbon", days: [{ day: 1 }] };
  const saved = { s: process.env.ITINERARY_SIGNING_SECRET, c: process.env.COGNITO_CLIENT_SECRET };
  try {
    delete process.env.ITINERARY_SIGNING_SECRET;
    process.env.COGNITO_CLIENT_SECRET = "would-have-been-the-fallback";
    assert.throws(() => createSaveToken(itinerary, {}), /ITINERARY_SIGNING_SECRET/);
    assert.throws(() => readSaveToken("a.b"), /ITINERARY_SIGNING_SECRET/, "verifying also needs the key, as before");

    process.env.ITINERARY_SIGNING_SECRET = "dedicated-secret";
    const token = createSaveToken(itinerary, { a: 1 });
    assert.equal(readSaveToken(token)?.itinerary.destination, "Lisbon");
    process.env.ITINERARY_SIGNING_SECRET = "another-secret";
    assert.equal(readSaveToken(token), null, "a different key does not verify");
  } finally {
    for (const [k, v] of [["ITINERARY_SIGNING_SECRET", saved.s], ["COGNITO_CLIENT_SECRET", saved.c]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});
