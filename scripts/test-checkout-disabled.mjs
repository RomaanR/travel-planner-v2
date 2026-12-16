// Checkout is switched off until Stripe is set up again (CHECKOUT_ENABLED in src/lib/checkout.ts):
// the route refuses before touching auth, Stripe or the database, and no buy button is live.
// Run: node --test scripts/test-checkout-disabled.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { CHECKOUT_ENABLED } from "../src/lib/checkout.ts";

// Every dependency of the route is a fake that records the call and would let a checkout succeed.
const calls = [];
const rec = (name, result) => async () => { calls.push(name); return result; };

globalThis.__qa = {
  mods: {
    "next/server": { NextResponse: Response },
    "@/lib/auth": { getCurrentUser: rec("auth", { userId: "user-1", email: "ada@example.com" }) },
    "@/lib/ratelimit": { checkoutRatelimit: { limit: rec("ratelimit", { success: true }) } },
    "@/lib/stripe": {
      stripe: {
        customers: { create: rec("stripe.customers.create", { id: "cus_1" }) },
        subscriptions: { list: rec("stripe.subscriptions.list", { data: [] }) },
        checkout: { sessions: { create: rec("stripe.checkout.sessions.create", { url: "https://checkout.example.test" }) } },
      },
    },
    "@/lib/db": {
      prisma: {
        subscription: { findFirst: rec("db.subscription.findFirst", null) },
        userProfile: { findUnique: rec("db.userProfile.findUnique", null), upsert: rec("db.userProfile.upsert", {}) },
      },
    },
    "@/lib/billing": { BLOCKING_SUBSCRIPTION_STATUSES: [] },
    "@/lib/freeCredits": { freeCreditsRemaining: rec("credits", 0), tombstoneKeyForEmail: rec("tombstone", null) },
    "@/lib/appUrl": { appBaseUrl: () => "https://travalbee.com" },
  },
};
globalThis.__qaStubs = Object.fromEntries(Object.entries(globalThis.__qa.mods).map(([k, v]) => [k, Object.keys(v)]));
await import("./qa-register.mjs");
const { POST } = await import("../src/app/api/stripe/checkout/route.ts");

test("checkout is switched off", () => {
  assert.equal(CHECKOUT_ENABLED, false);
});

test("POST /api/stripe/checkout refuses with 503 before any auth, Stripe or database call", async () => {
  process.env.STRIPE_PRICE_ID = "price_test";
  const res = await POST();
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /coming soon/i);
  assert.equal(body.url, undefined);
  assert.deepEqual(calls, []);
});

test("only the checkout route creates Stripe checkout sessions", () => {
  const src = new URL("../src/", import.meta.url);
  const creators = readdirSync(src, { recursive: true })
    .map((rel) => rel.replaceAll("\\", "/"))
    .filter((rel) => /\.tsx?$/.test(rel) && /checkout\.sessions\.create/.test(readFileSync(new URL(rel, src), "utf8")));
  assert.deepEqual(creators, ["app/api/stripe/checkout/route.ts"]);
});

test("every buy or upgrade button is gated on the switch", () => {
  for (const rel of ["app/pricing/page.tsx", "app/dashboard/page.tsx", "app/itinerary/page.tsx", "app/curate/CurateClient.tsx"]) {
    const src = readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
    assert.match(src, /CHECKOUT_ENABLED \?/, rel);
    assert.match(src, /coming soon/i, rel);
  }
});
