// Trip Pass and plan purchases: the real webhook and checkout routes and src/lib/billing.ts, with a
// stubbed Stripe and an in-memory database. Run: node --test scripts/test-billing-pass.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Prisma } from "@prisma/client";
import { fakeDb } from "./fake-db.mjs";

// ─── Stripe stand-in ──────────────────────────────────────────────────────────

const PAID_AT = Math.floor(Date.parse("2027-01-31T10:00:00.000Z") / 1000);
const stripeState = { intents: {}, disputes: {}, invoices: {}, subscriptions: {}, invoicePayments: {}, sessions: [], remoteSubs: [] };

/** A paid Trip Pass payment as the API returns it, with latest_charge expanded. */
function intent(id, over = {}, charge = {}) {
  return (stripeState.intents[id] = {
    id, status: "succeeded", amount_received: 499, currency: "usd",
    metadata: { kind: "trip_pass", clerkUserId: "u1" },
    latest_charge: { id: `ch_${id}`, created: PAID_AT, amount_refunded: 0, refunded: false, ...charge },
    ...over,
  });
}

const clone = (v) => structuredClone(v);
let db = fakeDb();

const stripe = {
  webhooks: { constructEvent: (body) => JSON.parse(body) },
  paymentIntents: { retrieve: async (id) => clone(stripeState.intents[id] ?? { id, metadata: {} }) },
  disputes: { list: async ({ payment_intent }) => ({ data: clone(stripeState.disputes[payment_intent] ?? []) }) },
  invoices: { retrieve: async (id) => clone(stripeState.invoices[id]) },
  invoicePayments: { list: async ({ payment }) => ({ data: stripeState.invoicePayments[payment.payment_intent] ?? [] }) },
  subscriptions: {
    retrieve: async (id) => clone(stripeState.subscriptions[id]),
    list: async () => ({ data: stripeState.remoteSubs }),
  },
  customers: { create: async () => ({ id: "cus_1" }), retrieve: async () => ({ metadata: {} }) },
  checkout: { sessions: { create: async (params) => { stripeState.sessions.push(params); return { url: "https://checkout.example.test" }; } } },
};

// The routes keep a reference to this object, so each test swaps the database behind it.
const prisma = new Proxy({}, { get: (_, prop) => db[prop] });

globalThis.__qa = {
  mods: {
    "next/server": { NextResponse: Response },
    "@/lib/auth": { getCurrentUser: async () => ({ userId: "u1", email: "ada@example.com" }) },
    "@/lib/ratelimit": { checkoutRatelimit: { limit: async () => ({ success: true }) } },
    "@/lib/stripe": { stripe },
    "@/lib/db": { prisma },
    "@/lib/appUrl": { appBaseUrl: () => "http://localhost:3000" },
  },
};
globalThis.__qaStubs = Object.fromEntries(Object.entries(globalThis.__qa.mods).map(([k, v]) => [k, Object.keys(v)]));
await import("./qa-register.mjs");

process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
process.env.NODE_ENV = "test";
const webhook = (await import("../src/app/api/stripe/webhook/route.ts")).POST;
const checkout = (await import("../src/app/api/stripe/checkout/route.ts")).POST;
const { preparePassSync } = await import("../src/lib/billing.ts");
const profile = (await import("../src/app/api/user/profile/route.ts")).GET;
const { recordGeneration } = await import("../src/lib/credits.ts");

let serial = 0;
async function deliver(type, object, opts = {}) {
  const id = opts.id ?? `evt_${++serial}`;
  const livemode = "livemode" in opts ? opts.livemode : false; // pass `livemode: undefined` to omit it
  const res = await webhook(new Request("http://localhost/api/stripe/webhook", {
    method: "POST", headers: { "stripe-signature": "sig" }, body: JSON.stringify({ id, type, livemode, data: { object } }),
  }));
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

const session = (over = {}) => ({ mode: "payment", payment_status: "paid", payment_intent: "pi_1", ...over });
const completed = (over) => deliver("checkout.session.completed", session(over));
const refunded = (paymentIntent = "pi_1") => deliver("charge.refunded", clone({ payment_intent: paymentIntent, ...stripeState.intents[paymentIntent]?.latest_charge }));
const dispute = (status, over = {}) => ({ id: "dp_1", payment_intent: "pi_1", charge: "ch_pi_1", amount: 499, currency: "usd", reason: "fraudulent", status, ...over });
async function disputeEvent(status, type = "charge.dispute.updated") {
  stripeState.disputes.pi_1 = [dispute(status)];
  return deliver(type, dispute(status));
}
const thePass = () => db.tables.tripPass[0];

function reset() {
  db = fakeDb();
  Object.assign(stripeState, { intents: {}, disputes: {}, invoices: {}, subscriptions: {}, invoicePayments: {}, sessions: [], remoteSubs: [] });
}

async function quietly(run) {
  const { log, warn, error } = console;
  console.log = console.warn = console.error = () => {};
  try { return await run(); } finally { Object.assign(console, { log, warn, error }); }
}

// ─── Purchase ─────────────────────────────────────────────────────────────────

test("a paid pass is granted once, however often the events arrive", async () => {
  reset();
  intent("pi_1");
  await deliver("checkout.session.completed", session(), { id: "evt_same" });
  assert.equal((await deliver("checkout.session.completed", session(), { id: "evt_same" })).duplicate, true);
  await completed();
  assert.equal(db.tables.tripPass.length, 1);
  const { expiresAt, purchasedAt, ...pass } = thePass();
  assert.deepEqual(pass, { id: "pi_1", userId: "u1", trips: 2, amountPaid: 499, amountRefunded: 0, currency: "usd", revokedAt: null, revokedReason: null });
  assert.equal(purchasedAt.toISOString(), "2027-01-31T10:00:00.000Z");
  assert.equal(expiresAt.toISOString(), "2028-01-31T10:00:00.000Z");
});

test("nothing is granted for an unpaid session, the wrong amount or currency, or another kind of payment", async () => {
  reset();
  intent("pi_1");
  await completed({ payment_status: "unpaid" });
  assert.equal(db.tables.tripPass.length, 0);
  for (const over of [{ amount_received: 1 }, { currency: "eur" }, { status: "requires_payment_method" }, { metadata: {} }]) {
    intent("pi_1", over);
    await quietly(() => completed());
    assert.equal(db.tables.tripPass.length, 0, JSON.stringify(over));
  }
});

// ─── Refunds and disputes ─────────────────────────────────────────────────────

test("a refund that arrives before the completion leaves the pass revoked", async () => {
  reset();
  intent("pi_1", {}, { amount_refunded: 499, refunded: true });
  await refunded();
  await completed();
  assert.equal(db.tables.tripPass.length, 1);
  assert.deepEqual([thePass().revokedReason, thePass().amountRefunded], ["refund", 499]);
  assert.ok(thePass().revokedAt);
});

test("a partial refund is recorded only", async () => {
  reset();
  intent("pi_1");
  await completed();
  intent("pi_1", {}, { amount_refunded: 100 });
  await refunded();
  assert.deepEqual([thePass().amountRefunded, thePass().revokedAt], [100, null]);
});

test("a later price change does not stop an old pass from being refunded", async () => {
  reset();
  intent("pi_1");
  await completed();
  intent("pi_1", { amount_received: 399 }, { amount_refunded: 399, refunded: true });
  await refunded();
  assert.equal(thePass().revokedReason, "refund");
});

test("an open or lost dispute takes the pass back; a won one returns it", async () => {
  for (const status of ["needs_response", "under_review", "warning_needs_response", "lost"]) {
    reset();
    intent("pi_1");
    await completed();
    await quietly(() => disputeEvent(status, "charge.dispute.created"));
    assert.equal(thePass().revokedReason, "dispute", status);
    await quietly(() => disputeEvent("won", "charge.dispute.closed"));
    assert.deepEqual([thePass().revokedAt, thePass().revokedReason], [null, null]);
  }
  assert.equal(db.tables.dispute[0].userId, "u1");
  assert.equal(db.tables.dispute[0].invoiceId, null);
});

test("winning a dispute does not restore a refunded pass", async () => {
  reset();
  intent("pi_1", {}, { amount_refunded: 499, refunded: true });
  await refunded();
  await quietly(() => disputeEvent("won", "charge.dispute.closed"));
  assert.equal(thePass().revokedReason, "refund");
});

test("a dispute that was already there keeps the pass revoked when the refund is added", async () => {
  reset();
  intent("pi_1");
  await quietly(() => disputeEvent("needs_response", "charge.dispute.created"));
  intent("pi_1", {}, { amount_refunded: 499, refunded: true });
  await refunded();
  await quietly(() => disputeEvent("won", "charge.dispute.closed"));
  assert.equal(thePass().revokedReason, "refund");
});

test("a slower handler with an older read never un-revokes", async () => {
  for (const revoke of [
    async () => { intent("pi_1", {}, { amount_refunded: 499, refunded: true }); await refunded(); },
    async () => { await quietly(() => disputeEvent("needs_response")); },
  ]) {
    reset();
    intent("pi_1", {}, { amount_refunded: 0 });
    await completed();
    const stale = await preparePassSync("pi_1"); // read before the refund or dispute existed
    await revoke();
    const before = { ...thePass() };
    await db.$transaction(stale.write);
    assert.deepEqual(thePass(), before);
  }
});

test("subscription invoices still take the invoice path, and a refunded amount only grows", async () => {
  reset();
  stripeState.subscriptions.sub_1 = {
    id: "sub_1", customer: "cus_1", status: "active", metadata: { clerkUserId: "u1" }, cancel_at_period_end: false,
    items: { data: [{ price: { id: "price_x", recurring: { interval: "year" } }, current_period_start: PAID_AT, current_period_end: PAID_AT + 31_536_000 }] },
  };
  stripeState.invoices.in_1 = {
    id: "in_1", customer: "cus_1", status: "paid", billing_reason: "subscription_create", currency: "usd", amount_due: 4999, amount_paid: 4999,
    status_transitions: { paid_at: PAID_AT }, parent: { subscription_details: { subscription: "sub_1", metadata: { clerkUserId: "u1" } } },
  };
  stripeState.invoicePayments.pi_sub = [{ invoice: "in_1" }];

  await deliver("invoice.paid", { id: "in_1" });
  assert.equal(db.tables.subscription[0].interval, "year");
  assert.deepEqual([db.tables.userProfile[0].isPremium, db.tables.userProfile[0].stripeCustomerId], [true, "cus_1"]);
  assert.ok(!db.writes.some(([, , args]) => "availableCredits" in (args.data ?? {})), "no credit grants: balances are derived");

  await deliver("charge.refunded", { payment_intent: "pi_sub", amount_refunded: 4999, refunded: true });
  await deliver("charge.refunded", { payment_intent: "pi_sub", amount_refunded: 100, refunded: false });
  assert.equal(db.tables.invoice[0].amountRefunded, 4999);
  assert.equal(db.tables.tripPass.length, 0);
});

// ─── Test events in production ────────────────────────────────────────────────

async function inEnv(NODE_ENV, run) {
  const saved = process.env.NODE_ENV;
  process.env.NODE_ENV = NODE_ENV;
  try { return await run(); } finally { process.env.NODE_ENV = saved; }
}

test("outside development and test, anything not explicitly live is acknowledged and ignored", async () => {
  for (const env of ["production", "Production", "prod", "staging", ""]) {
    for (const livemode of [false, undefined, "true", 1]) {
      reset();
      intent("pi_1");
      const res = await inEnv(env, () => deliver("checkout.session.completed", session(), { livemode }));
      assert.equal(res.ignored, true, `NODE_ENV=${JSON.stringify(env)} livemode=${livemode}`);
      assert.deepEqual([db.tables.tripPass.length, db.tables.stripeEvent.length], [0, 0], `NODE_ENV=${JSON.stringify(env)}`);
    }
  }
});

test("live events are processed in production", async () => {
  for (const env of ["production", "Production", ""]) {
    reset();
    intent("pi_1");
    const res = await inEnv(env, () => deliver("checkout.session.completed", session(), { livemode: true }));
    assert.equal(res.ignored, undefined, `NODE_ENV=${JSON.stringify(env)}`);
    assert.equal(db.tables.tripPass.length, 1, `NODE_ENV=${JSON.stringify(env)}`);
  }
});

test("test-mode events are processed only in development and test (local stripe listen)", async () => {
  for (const env of ["development", "test"]) {
    reset();
    intent("pi_1");
    const res = await inEnv(env, () => deliver("checkout.session.completed", session(), { livemode: false }));
    assert.equal(res.ignored, undefined, env);
    assert.equal(db.tables.tripPass.length, 1, env);
  }
});

// ─── Checkout ─────────────────────────────────────────────────────────────────

async function buy(body) {
  process.env.STRIPE_SECRET_KEY = "sk_test_123";
  const res = await checkout(new Request("http://localhost/api/stripe/checkout", { method: "POST", body }));
  return { status: res.status, body: await res.json() };
}
const buyPlan = (plan) => buy(JSON.stringify({ plan }));

test("checkout: the Trip Pass is a one-off card payment at the plan price", async () => {
  reset();
  assert.equal((await buyPlan("trip_pass")).status, 200);
  const [s] = stripeState.sessions;
  assert.equal(s.mode, "payment");
  assert.deepEqual(s.line_items, [{ quantity: 1, price_data: { currency: "usd", unit_amount: 499, product_data: { name: "TravalBee Trip Pass" } } }]);
  assert.deepEqual(s.payment_intent_data, { metadata: { clerkUserId: "u1", kind: "trip_pass" } });
  assert.deepEqual(s.metadata, { clerkUserId: "u1", kind: "trip_pass" });
  assert.deepEqual(s.payment_method_types, ["card"]);
  assert.ok(!("allow_promotion_codes" in s) && !("invoice_creation" in s) && !("subscription_data" in s));
  assert.ok(!db.writes.some(([, , args]) => "availableCredits" in (args.create ?? {})), "no credit snapshot on the customer upsert");
});

test("checkout: monthly and annual are subscriptions with inline prices", async () => {
  for (const [plan, unit_amount, interval] of [["monthly", 699, "month"], ["annual", 4999, "year"]]) {
    reset();
    await buyPlan(plan);
    const [s] = stripeState.sessions;
    assert.equal(s.mode, "subscription", plan);
    assert.equal(s.line_items[0].price_data.unit_amount, unit_amount);
    assert.deepEqual(s.line_items[0].price_data.recurring, { interval });
    assert.ok(!("price" in s.line_items[0]));
    assert.deepEqual(s.subscription_data, { metadata: { clerkUserId: "u1" } });
  }
});

test("checkout: a subscriber cannot subscribe again but can still buy a pass", async () => {
  reset();
  db = fakeDb({ subscription: [{ id: "sub_1", userId: "u1", status: "past_due" }] });
  const second = await buyPlan("annual");
  assert.equal(second.status, 409);
  assert.equal(second.body.portalUrl, "/api/stripe/portal");
  assert.equal((await buyPlan("trip_pass")).status, 200);

  reset();
  stripeState.remoteSubs = [{ status: "active" }]; // Stripe knows before the webhook lands
  assert.equal((await buyPlan("monthly")).status, 409);
  assert.equal(stripeState.sessions.length, 0);
});

test("checkout: an unknown or missing plan is a 400 and reaches no Stripe session", async () => {
  reset();
  for (const body of [JSON.stringify({ plan: "gold" }), "{}", "not json", ""]) {
    assert.equal((await buy(body)).status, 400, body);
  }
  assert.equal(stripeState.sessions.length, 0);
});

// ─── Profile and counters ─────────────────────────────────────────────────────

test("a bought pass reaches the profile the planners read: plan, trip length and balances", async () => {
  reset();
  const free = await (await profile()).json();
  assert.deepEqual([free.plan, free.maxDays, free.remaining, free.isPremium], ["free", 3, 1, false]);
  intent("pi_1", {}, { created: Math.floor(Date.now() / 1000) });
  await completed();
  const withPass = await (await profile()).json();
  assert.deepEqual([withPass.plan, withPass.maxDays, withPass.pass, withPass.remaining], ["trip_pass", 7, 2, 3]);
  assert.ok(Date.parse(withPass.passExpiresAt) > Date.now());
});

test("recordGeneration creates the profile once and then counts up", async () => {
  reset();
  await recordGeneration("u9");
  await recordGeneration("u9");
  assert.equal(db.tables.userProfile.length, 1);
  assert.equal(db.tables.userProfile[0].totalGenerations, 2);
});

// ─── Paid periods ─────────────────────────────────────────────────────────────

const DAY_S = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);

function subscriptionPeriod(start) {
  stripeState.subscriptions.sub_1 = {
    id: "sub_1", customer: "cus_1", status: "active", metadata: { clerkUserId: "u1" }, cancel_at_period_end: false,
    items: { data: [{ price: { recurring: { interval: "month" } }, current_period_start: start, current_period_end: start + 30 * DAY_S }] },
  };
}

function periodInvoice(id, reason, paidAt, amount) {
  stripeState.invoices[id] = {
    id, customer: "cus_1", status: "paid", billing_reason: reason, currency: "usd", amount_due: amount, amount_paid: amount,
    status_transitions: { paid_at: paidAt }, parent: { subscription_details: { subscription: "sub_1", metadata: { clerkUserId: "u1" } } },
  };
}

const planTrips = async () => {
  const b = await (await profile()).json();
  return [b.subscription, b.paymentPending];
};

test("first purchase and renewal, paid or $0: the invoice is recorded with its payment time and unlocks the period", async () => {
  for (const amount of [699, 0]) {
    reset();
    const first = nowS() - 31 * DAY_S;
    subscriptionPeriod(first);
    periodInvoice("in_1", "subscription_create", first, amount);
    await deliver("checkout.session.completed", { mode: "subscription", invoice: "in_1", subscription: "sub_1" });
    assert.equal(db.tables.invoice[0].paidAt.getTime(), first * 1000);

    // Stripe moves the period on while still "active"; the subscription event lands before invoice.paid.
    const second = nowS() - 3600;
    subscriptionPeriod(second);
    await deliver("customer.subscription.updated", { id: "sub_1" });
    assert.deepEqual(await planTrips(), [0, true], `renewal not yet paid (${amount})`);

    periodInvoice("in_2", "subscription_cycle", second + 60, amount);
    await deliver("invoice.paid", { id: "in_2" });
    assert.deepEqual(await planTrips(), [3, false], `renewal paid (${amount})`);
  }
});

// ─── Two first deliveries at once ─────────────────────────────────────────────

/** The fake has no rollback: undo the StripeEvent row the way Postgres would when the write fails. */
function rollBackEvents() {
  const real = db.$transaction;
  db.$transaction = async (run) => {
    const before = db.tables.stripeEvent.length;
    try { return await real(run); }
    catch (err) { db.tables.stripeEvent.length = before; throw err; }
  };
}
const collision = () => new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "5.22.0", meta: { target: ["id"] } });

test("a new pass created by a concurrent delivery is retried once, not answered with a 500", async () => {
  reset();
  rollBackEvents();
  intent("pi_1");
  const real = db.tripPass.upsert;
  let collisions = 1;
  db.tripPass.upsert = async (args) => {
    if (collisions-- > 0) {
      await real(args); // the other delivery committed the row first
      throw collision();
    }
    return real(args);
  };
  await completed();
  assert.equal(db.tables.tripPass.length, 1);
  assert.equal(db.tables.stripeEvent.length, 1, "this event is recorded as processed");
});

test("a unique violation that persists is still a 500, after one retry", async () => {
  reset();
  rollBackEvents();
  intent("pi_1");
  let attempts = 0;
  db.tripPass.upsert = async () => { attempts++; throw collision(); };
  const res = await quietly(() => webhook(new Request("http://localhost/api/stripe/webhook", {
    method: "POST", headers: { "stripe-signature": "sig" },
    body: JSON.stringify({ id: "evt_stuck", type: "checkout.session.completed", livemode: false, data: { object: session() } }),
  })));
  assert.equal(res.status, 500);
  assert.equal(attempts, 2);
  assert.equal(db.tables.stripeEvent.length, 0);
});

test("paid is final: a late or older unpaid read never overwrites a paid invoice", async () => {
  reset();
  const start = nowS() - 3600;
  subscriptionPeriod(start);
  periodInvoice("in_1", "subscription_create", start + 60, 699);
  const paid = stripeState.invoices.in_1;
  const open = { ...paid, status: "open", amount_paid: 0, status_transitions: { paid_at: null } };

  stripeState.invoices.in_1 = open;
  await deliver("invoice.payment_failed", { id: "in_1" });
  assert.equal(db.tables.invoice[0].status, "open");
  stripeState.invoices.in_1 = paid;
  await deliver("invoice.paid", { id: "in_1" });
  stripeState.invoices.in_1 = open; // read before the payment, written after it
  await deliver("invoice.payment_failed", { id: "in_1" });

  const [row] = db.tables.invoice;
  assert.deepEqual([row.status, row.amountPaid, row.paidAt?.getTime()], ["paid", 699, (start + 60) * 1000]);
  assert.deepEqual(await planTrips(), [3, false]);
});
