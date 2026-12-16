// Balances and reserve / commit / release (src/lib/entitlements.ts) against an in-memory database.
// Run: node --test scripts/test-entitlements.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "./fake-db.mjs";
import { commitTrip, getEntitlements, releaseTrip, reserveTrip } from "../src/lib/entitlements.ts";

const NOW = new Date("2027-06-15T12:00:00.000Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const ago = (ms) => new Date(NOW.getTime() - ms);
const date = (iso) => new Date(`${iso}T00:00:00.000Z`);

const user = (over = {}) => ({ id: "u1", createdAt: date("2027-01-10"), ...over });
const pass = (id, over = {}) => ({ id, userId: "u1", trips: 2, expiresAt: date("2028-01-01"), ...over });
const log = (over = {}) => ({ userId: "u1", createdAt: ago(DAY), success: true, chargedTo: null, ...over });
const sub = (over = {}) => ({
  id: "sub_1", userId: "u1", status: "active", interval: "month",
  currentPeriodStart: date("2027-06-01"), currentPeriodEnd: date("2027-07-01"), ...over,
});
const invoice = (over = {}) => ({
  id: "in_1", subscriptionId: "sub_1", status: "paid", billingReason: "subscription_create",
  amountPaid: 699, paidAt: date("2027-06-01"), ...over,
});
const charge = (requestId, over = {}) => ({ requestId, userId: "u1", source: "subscription", createdAt: ago(DAY), committedAt: ago(DAY), ...over });

const balances = (db, now = NOW) => getEntitlements(db, "u1", { now });
let serial = 0;
const reserve = (db, days = 2, requestId = `r${++serial}`, now = NOW) => reserveTrip(db, { userId: "u1", requestId, days, now });
/** Reserve and commit, as a successful generation does. */
async function use(db, days = 2) {
  const requestId = `r${++serial}`;
  const r = await reserve(db, days, requestId);
  if (r.ok) await commitTrip(db, "u1", requestId);
  return r.ok ? r.source : r.reason;
}

// ─── Free ─────────────────────────────────────────────────────────────────────

test("free: one trip per rolling 30 days, up to 3 days, and no profile is needed", async () => {
  const db = fakeDb();
  assert.deepEqual(await balances(db), {
    isPremium: false, plan: "free", remaining: 1, maxDays: 3, free: 1, subscription: 0, pass: 0, refreshesAt: null, passExpiresAt: null,
    paymentPending: false,
  });
  assert.equal(await use(db, 4), "upgrade_required");
  assert.equal(await use(db, 3), "free");
  assert.equal(db.tables.tripCharge.length, 0, "a free trip writes no charge: its CostLog row is the charge");
});

test("free: a successful free or legacy log uses the trip; pass, subscription and failed logs do not", async () => {
  for (const [row, free] of [
    [{}, 0], [{ chargedTo: "free" }, 0], [{ chargedTo: "pass" }, 1], [{ chargedTo: "subscription" }, 1],
    [{ chargedTo: "legacy" }, 1], [{ success: false }, 1], [{ createdAt: ago(31 * DAY) }, 1], [{ userId: "other" }, 1],
  ]) {
    assert.equal((await balances(fakeDb({ costLog: [log(row)] }))).free, free, JSON.stringify(row));
  }
});

test("free: the tombstone of a deleted account counts, bonus trips stack, and the refresh date is when one returns", async () => {
  const db = fakeDb({ costLog: [log({ userId: "tomb:x", createdAt: ago(10 * DAY) })] });
  const b = await getEntitlements(db, "u1", { now: NOW, tombstoneKey: "tomb:x" });
  assert.equal(b.free, 0);
  assert.equal(b.refreshesAt.getTime(), ago(10 * DAY).getTime() + 30 * DAY);

  const bonus = fakeDb({ userProfile: [user({ bonusCredits: 2 })], costLog: [log({ createdAt: ago(20 * DAY) }), log({ createdAt: ago(2 * DAY) })] });
  assert.equal((await balances(bonus)).free, 1);
  bonus.tables.costLog.push(log({ createdAt: ago(DAY) }), log({ createdAt: ago(DAY) }));
  const used = await balances(bonus);
  assert.equal(used.free, 0);
  // Four rows against an allowance of three: one is free again only when the second oldest leaves.
  assert.equal(used.refreshesAt.getTime(), ago(2 * DAY).getTime() + 30 * DAY);
});

// ─── Trip Pass ────────────────────────────────────────────────────────────────

test("pass: free trip first for 3 days or fewer, then the pass; 4 to 7 days take the pass", async () => {
  const db = fakeDb({ tripPass: [pass("pi_1")] });
  assert.equal((await balances(db)).maxDays, 7);
  assert.equal((await balances(db)).plan, "trip_pass");
  assert.equal((await balances(db)).remaining, 3);
  assert.equal(await use(db, 3), "free");
  db.tables.costLog.push(log({ chargedTo: "free" }));
  assert.equal(await use(db, 3), "pass");
  assert.equal(await use(db, 7), "pass");
  assert.equal(await use(db, 3), "no_credits");
  assert.equal((await balances(db)).maxDays, 3, "an empty pass no longer lengthens the calendar");
});

test("pass trips do not consume the free trip", async () => {
  const db = fakeDb({ tripPass: [pass("pi_1")] });
  assert.equal(await use(db, 5), "pass");
  db.tables.costLog.push(log({ chargedTo: "pass" }));
  assert.equal((await balances(db)).free, 1);
});

test("passes stack and the soonest to expire is used first", async () => {
  const db = fakeDb({ tripPass: [pass("late", { expiresAt: date("2028-05-01") }), pass("soon", { expiresAt: date("2027-09-01") })] });
  const b = await balances(db);
  assert.equal(b.pass, 4);
  assert.equal(b.passExpiresAt.getTime(), date("2027-09-01").getTime());
  for (let i = 0; i < 3; i++) await use(db, 7);
  assert.deepEqual(db.tables.tripCharge.map((c) => c.passId), ["soon", "soon", "late"]);
  assert.equal((await balances(db)).passExpiresAt.getTime(), date("2028-05-01").getTime());
});

test("expired and revoked passes give nothing", async () => {
  const db = fakeDb({ tripPass: [pass("old", { expiresAt: ago(1) }), pass("gone", { revokedAt: ago(DAY), revokedReason: "refund" })] });
  assert.equal((await balances(db)).pass, 0);
  assert.equal(await use(db, 5), "upgrade_required");
});

// ─── Subscription ─────────────────────────────────────────────────────────────

const subscriber = (seed = {}) => fakeDb({ userProfile: [user({ isPremium: true })], subscription: [sub()], invoice: [invoice()], ...seed });

test("subscription: 3 per month, then a pass, never a free trip", async () => {
  const db = subscriber({ tripPass: [pass("pi_1", { trips: 1 })] });
  const b = await balances(db);
  assert.deepEqual([b.plan, b.free, b.subscription, b.pass, b.remaining, b.maxDays], ["monthly", 0, 3, 1, 4, 7]);
  assert.equal(b.refreshesAt.getTime(), date("2027-07-01").getTime());
  const sources = [];
  for (let i = 0; i < 5; i++) sources.push(await use(db, 7));
  assert.deepEqual(sources, ["subscription", "subscription", "subscription", "pass", "no_credits"]);
});

test("subscription trips do not consume the free trip after the subscription ends", async () => {
  const db = subscriber();
  await use(db, 2);
  db.tables.costLog.push(log({ chargedTo: "subscription" }));
  db.tables.userProfile[0].isPremium = false;
  assert.equal((await balances(db)).free, 1);
});

test("subscription: earlier months do not count, and nothing rolls over", async () => {
  const db = subscriber({ tripCharge: [charge("old", { createdAt: date("2027-05-20") }), charge("new", { createdAt: date("2027-06-02") })] });
  assert.equal((await balances(db)).subscription, 2);
});

test("annual: 3 a month, not 36 up front, refreshing each month", async () => {
  const db = subscriber({
    subscription: [sub({ interval: "year", currentPeriodStart: date("2027-03-01"), currentPeriodEnd: date("2028-03-01") })],
    invoice: [invoice({ amountPaid: 4999, paidAt: date("2027-03-01") })], // one payment covers all twelve months
    tripCharge: [charge("a", { createdAt: date("2027-06-02") }), charge("b", { createdAt: date("2027-06-03") })],
  });
  const b = await balances(db);
  assert.deepEqual([b.plan, b.subscription], ["annual", 1]);
  assert.equal(b.refreshesAt.getTime(), date("2027-07-01").getTime());
  assert.equal((await balances(db, date("2027-07-02"))).subscription, 3);
});

// The period has moved on to July; only June has been paid for.
const july = { currentPeriodStart: date("2027-07-01"), currentPeriodEnd: date("2027-08-01") };
const JULY = date("2027-07-02");
const planState = async (db, now = JULY) => {
  const b = await balances(db, now);
  return [b.subscription, b.paymentPending, b.refreshesAt];
};

test("active in a new period with only the old invoice paid: no plan trips and no carry-over, until the renewal is paid", async () => {
  const db = subscriber({ subscription: [sub(july)], tripPass: [pass("pi_1")] });
  assert.deepEqual(await planState(db), [0, true, null]);
  const b = await balances(db, JULY);
  assert.deepEqual([b.isPremium, b.pass, b.remaining, b.maxDays], [true, 2, 2, 7], "pass trips are unaffected");
  assert.equal((await reserve(db, 7, "during", JULY)).source, "pass");

  db.tables.invoice.push(invoice({ id: "in_july", billingReason: "subscription_cycle", paidAt: date("2027-07-01"), amountRefunded: 0 }));
  const paid = await balances(db, JULY);
  assert.deepEqual([paid.subscription, paid.paymentPending], [3, false]);
});

test("past_due, one and two cycles behind: no plan trips", async () => {
  for (const currentPeriodStart of [date("2027-07-01"), date("2027-08-01")]) {
    const now = new Date(currentPeriodStart.getTime() + DAY);
    const db = subscriber({ subscription: [sub({ status: "past_due", currentPeriodStart, currentPeriodEnd: date("2027-09-01") })] });
    assert.deepEqual(await planState(db, now), [0, true, null]);
  }
});

test("past_due stays at zero even when an older invoice has just been collected", async () => {
  const db = subscriber({
    subscription: [sub({ ...july, status: "past_due" })],
    invoice: [invoice({ paidAt: date("2027-07-01") })],
  });
  assert.deepEqual(await planState(db), [0, true, null]);
});

test("the payment must be for this period: paid at most an hour before it started", async () => {
  const trips = async (paidAt) => (await balances(subscriber({ subscription: [sub(july)], invoice: [invoice({ paidAt })] }), JULY)).subscription;
  assert.equal(await trips(new Date("2027-06-30T23:30:00.000Z")), 3);
  assert.equal(await trips(new Date("2027-06-30T22:00:00.000Z")), 0);
  assert.equal(await trips(null), 0);
});

test("a subscription row without a period cannot prove payment; a hand-set subscriber needs none", async () => {
  assert.equal((await balances(subscriber({ subscription: [sub({ currentPeriodStart: null })] }))).subscription, 0);
  const comp = await balances(fakeDb({ userProfile: [user({ isPremium: true })] }));
  assert.deepEqual([comp.subscription, comp.paymentPending], [3, false]);
});

test("a fully refunded current invoice blocks the subscription trips; partial, free and older invoices do not", async () => {
  const trips = async (invoices) => (await balances(subscriber({ invoice: invoices }))).subscription;
  assert.equal(await trips([invoice({ amountRefunded: 699 })]), 0);
  assert.equal((await balances(subscriber({ invoice: [invoice({ amountRefunded: 699 })] }))).paymentPending, true);
  assert.equal(await trips([invoice({ amountRefunded: 100 })]), 3);
  assert.equal(await trips([invoice({ amountPaid: 0 })]), 3, "a 100% promotion code");
  assert.equal(await trips([
    invoice({ id: "in_old", amountRefunded: 699, paidAt: date("2027-05-01") }),
    invoice({ id: "in_new", billingReason: "subscription_cycle" }),
  ]), 3);
  assert.equal(await trips([invoice(), invoice({ id: "in_up", billingReason: "subscription_update", amountRefunded: 699, paidAt: date("2027-06-10") })]), 3);
});

test("a live subscription wins over a past_due or cancelled one", async () => {
  const db = subscriber({
    subscription: [
      sub({ id: "sub_dead", status: "canceled", interval: "year" }),
      sub({ id: "sub_due", status: "past_due", interval: "year", currentPeriodStart: date("2027-06-10") }),
      sub(),
    ],
  });
  assert.deepEqual([(await balances(db)).plan, (await balances(db)).subscription], ["monthly", 3]);
});

test("a subscriber without a subscription row counts months from sign-up; bonus trips count once", async () => {
  const db = fakeDb({
    userProfile: [user({ isPremium: true, bonusCredits: 2 })],
    tripCharge: [charge("before", { createdAt: date("2027-06-09") }), charge("after", { createdAt: date("2027-06-11") })],
  });
  const b = await balances(db);
  assert.deepEqual([b.free, b.subscription, b.remaining], [0, 4, 4]);
  assert.equal(b.refreshesAt.getTime(), date("2027-07-10").getTime());
});

// ─── Reserve, commit, release ─────────────────────────────────────────────────

test("reserve holds a trip, release gives it back once, commit keeps it", async () => {
  const db = subscriber();
  await reserve(db, 2, "a");
  assert.equal((await balances(db)).subscription, 2);
  await releaseTrip(db, "u1", "a");
  const releasedAt = db.tables.tripCharge[0].releasedAt;
  await releaseTrip(db, "u1", "a");
  assert.equal(db.tables.tripCharge[0].releasedAt, releasedAt, "a second release changes nothing");
  assert.equal((await balances(db)).subscription, 3);
  await commitTrip(db, "u1", "a");
  assert.equal(db.tables.tripCharge[0].committedAt, null, "a released trip cannot be committed");

  await reserve(db, 2, "b");
  await commitTrip(db, "u1", "b");
  await releaseTrip(db, "u1", "b");
  assert.equal(db.tables.tripCharge[1].releasedAt, null, "a committed trip cannot be released");
  assert.equal((await balances(db)).subscription, 2);
});

test("one user cannot commit or release another's charge", async () => {
  const db = subscriber();
  await reserve(db, 2, "mine");
  await releaseTrip(db, "u2", "mine");
  await commitTrip(db, "u2", "mine");
  assert.deepEqual([db.tables.tripCharge[0].releasedAt, db.tables.tripCharge[0].committedAt], [null, null]);
});

test("a repeated requestId is refused and leaves the first charge alone", async () => {
  const db = subscriber();
  await reserve(db, 2, "same");
  assert.deepEqual(await reserve(db, 2, "same"), { ok: false, reason: "duplicate" });
  assert.equal(db.tables.tripCharge.length, 1);
  assert.equal(db.tables.tripCharge[0].releasedAt, null);
});

test("other database errors are thrown, not swallowed", async () => {
  const db = subscriber();
  db.tripCharge.create = async () => { throw new Error("db down"); };
  await assert.rejects(reserve(db), /db down/);
});

test("an abandoned reservation frees itself after 15 minutes; a committed one stays", async () => {
  const db = subscriber({ tripCharge: [
    charge("young", { createdAt: ago(14 * MIN), committedAt: null }),
    charge("stale", { createdAt: ago(16 * MIN), committedAt: null }),
    charge("paid", { createdAt: ago(DAY) }),
  ] });
  assert.equal((await balances(db)).subscription, 1);
});

test("two requests racing for the last trip: the per-user lock lets exactly one through", async () => {
  const db = fakeDb({ tripPass: [pass("pi_1", { trips: 1 })] });
  const results = await Promise.all([reserve(db, 5, "a"), reserve(db, 5, "b")]);
  assert.deepEqual(results.map((r) => r.ok).sort(), [false, true]);
  assert.equal(db.tables.tripCharge.length, 1);
  assert.match(db.raw[0], /pg_advisory_xact_lock\(hashtextextended\(\?, 0\)\)/);
});

test("commit is retried once", async () => {
  const db = subscriber();
  await reserve(db, 2, "a");
  const real = db.tripCharge.updateMany;
  let failures = 1;
  db.tripCharge.updateMany = async (args) => { if (failures-- > 0) throw new Error("blip"); return real(args); };
  await commitTrip(db, "u1", "a");
  assert.ok(db.tables.tripCharge[0].committedAt);
  failures = 2;
  await assert.rejects(commitTrip(db, "u1", "a"), /blip/);
});
