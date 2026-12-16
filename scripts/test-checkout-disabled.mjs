// Checkout is switched off until Stripe is set up again (CHECKOUT_ENABLED in src/lib/checkout.ts):
// the route refuses before touching auth, Stripe or the database, and no buy button is live. The local
// test flag can never turn it on in production or with a live key.
// Run: node --test scripts/test-checkout-disabled.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
  delete process.env.NEXT_PUBLIC_CHECKOUT_TEST;
  process.env.STRIPE_SECRET_KEY = "sk_test_123";
  const res = await POST();
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /coming soon/i);
  assert.equal(body.url, undefined);
  assert.deepEqual(calls, []);
});

const request = () => new Request("http://localhost/api/stripe/checkout", { method: "POST", body: JSON.stringify({ plan: "monthly" }) });

async function withEnv(env, run) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try { return await run(); } finally { process.env = saved; }
}

test("the test flag is ignored in production and refused with a live or missing key", async () => {
  const flag = { NEXT_PUBLIC_CHECKOUT_TEST: "true" };
  for (const env of [
    { ...flag, NODE_ENV: "production", STRIPE_SECRET_KEY: "sk_test_123" },
    { ...flag, NODE_ENV: "development", STRIPE_SECRET_KEY: "sk_live_123" },
    { ...flag, NODE_ENV: "development", STRIPE_SECRET_KEY: "rk_test_123" },
    { ...flag, NODE_ENV: "development", STRIPE_SECRET_KEY: "" },
    { NEXT_PUBLIC_CHECKOUT_TEST: "1", NODE_ENV: "development", STRIPE_SECRET_KEY: "sk_test_123" },
  ]) {
    calls.length = 0;
    const res = await withEnv(env, () => POST(request()));
    assert.equal(res.status, 503, JSON.stringify(env));
    assert.deepEqual(calls, []);
  }
  // Control: locally, with a test key, the same request does reach Stripe.
  calls.length = 0;
  const res = await withEnv({ ...flag, NODE_ENV: "development", STRIPE_SECRET_KEY: "sk_test_123" }, () => POST(request()));
  assert.equal(res.status, 200);
  assert.ok(calls.includes("stripe.checkout.sessions.create"));
});

test("the buy buttons' switch: off by default and in production, on only for local testing", async () => {
  const load = (tag, env) => withEnv(env, async () => (await import(`../src/lib/checkout.ts?${tag}`)).CHECKOUT_UI_ENABLED);
  assert.equal(await load("off", { NODE_ENV: "development", NEXT_PUBLIC_CHECKOUT_TEST: "" }), false);
  assert.equal(await load("prod", { NODE_ENV: "production", NEXT_PUBLIC_CHECKOUT_TEST: "true" }), false);
  assert.equal(await load("dev", { NODE_ENV: "development", NEXT_PUBLIC_CHECKOUT_TEST: "true" }), true);
});

test("nothing that builds or deploys production sets the test flag", () => {
  const root = new URL("../", import.meta.url);
  const files = ["Dockerfile", "next.config.mjs", "package.json"];
  for (const dir of ["infra", ".github"]) {
    for (const rel of readdirSync(new URL(`${dir}/`, root), { recursive: true, withFileTypes: true })) {
      if (rel.isFile() && !rel.parentPath.includes(".terraform")) files.push(`${rel.parentPath.replaceAll("\\", "/")}/${rel.name}`);
    }
  }
  assert.ok(files.length > 20, "infra and workflows were scanned");
  for (const file of files) {
    const url = existsSync(file) ? file : new URL(file, root);
    assert.doesNotMatch(readFileSync(url, "utf8"), /CHECKOUT_TEST/, file);
  }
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
    assert.match(src, /CHECKOUT_UI_ENABLED( \?|\))/, rel);
    assert.match(src, /coming soon/i, rel);
  }
});
