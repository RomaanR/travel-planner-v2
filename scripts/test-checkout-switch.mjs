// Checkout is switched on (CHECKOUT_ENABLED in src/lib/checkout.ts). The route refuses before touching auth,
// Stripe or the database unless the key fits the environment: a Stripe test key when NODE_ENV is exactly
// "development" or "test"; otherwise a live key, and only on the Host travalbee.com. So a live key in a
// developer's .env.local (even with NODE_ENV=production on localhost) can never create a real checkout.
// Run: node --test scripts/test-checkout-switch.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CHECKOUT_ENABLED, CHECKOUT_UI_ENABLED, checkoutAllowed } from "../src/lib/checkout.ts";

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

const HOST = "travalbee.com";
const request = (host = HOST) =>
  new Request("http://localhost/api/stripe/checkout", {
    method: "POST",
    headers: host === null ? {} : { host },
    body: JSON.stringify({ plan: "monthly" }),
  });

async function withEnv(env, run) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try { return await run(); } finally { process.env = saved; }
}

function withEnvSync(env, run) {
  const saved = { ...process.env };
  Object.assign(process.env, env);
  try { return run(); } finally { process.env = saved; }
}

const LIVE = ["rk_live_123", "sk_live_123"];
const TEST = ["sk_test_123", "rk_test_123"];
const ODD_ENVS = ["production", "Production", "prod", "staging", ""];

test("checkout and the buy buttons are switched on", () => {
  assert.equal(CHECKOUT_ENABLED, true);
  assert.equal(CHECKOUT_UI_ENABLED, true);
});

test("checkoutAllowed: development and test accept only Stripe test keys, on any host", () => {
  const allowed = (NODE_ENV, STRIPE_SECRET_KEY, host) => withEnvSync({ NODE_ENV, STRIPE_SECRET_KEY }, () => checkoutAllowed(host));
  for (const NODE_ENV of ["development", "test"]) {
    for (const host of ["localhost:3000", HOST, null]) {
      for (const key of TEST) assert.equal(allowed(NODE_ENV, key, host), true, `${NODE_ENV} ${key} ${host}`);
      for (const key of [...LIVE, "", "whsec_123", "pk_test_123"]) assert.equal(allowed(NODE_ENV, key, host), false, `${NODE_ENV} "${key}" ${host}`);
    }
  }
  delete process.env.STRIPE_SECRET_KEY;
  assert.equal(withEnvSync({ NODE_ENV: "development" }, () => checkoutAllowed("localhost:3000")), false);
});

test("checkoutAllowed: production needs a live key AND the host travalbee.com", () => {
  const allowed = (NODE_ENV, STRIPE_SECRET_KEY, host) => withEnvSync({ NODE_ENV, STRIPE_SECRET_KEY }, () => checkoutAllowed(host));
  for (const NODE_ENV of ODD_ENVS) {
    for (const key of LIVE) {
      assert.equal(allowed(NODE_ENV, key, HOST), true, `${NODE_ENV} ${key}`);
      for (const host of ["localhost:3000", "localhost", "127.0.0.1:3000", "www.travalbee.com", "travalbee.com:3000", "evil.travalbee.com", "TRAVALBEE.COM", "", null, undefined]) {
        assert.equal(allowed(NODE_ENV, key, host), false, `${NODE_ENV} ${key} host=${host}`);
      }
    }
    // A test key (or none) is refused even on the right host: it would create test customers on the live site.
    for (const key of [...TEST, "", "whsec_123"]) assert.equal(allowed(NODE_ENV, key, HOST), false, `${NODE_ENV} "${key}"`);
  }
});

test("POST /api/stripe/checkout: production with a live key on travalbee.com creates a session", async () => {
  for (const key of LIVE) {
    calls.length = 0;
    const res = await withEnv({ NODE_ENV: "production", STRIPE_SECRET_KEY: key }, () => POST(request(HOST)));
    assert.equal(res.status, 200, key);
    assert.equal((await res.json()).url, "https://checkout.example.test");
    assert.ok(calls.includes("stripe.checkout.sessions.create"), key);
  }
});

test("POST /api/stripe/checkout: production with a live key on localhost or without a Host header is refused before any call", async () => {
  for (const host of ["localhost:3000", "127.0.0.1:3000", "www.travalbee.com", null]) {
    for (const key of LIVE) {
      calls.length = 0;
      const res = await withEnv({ NODE_ENV: "production", STRIPE_SECRET_KEY: key }, () => POST(request(host)));
      assert.equal(res.status, 503, `${key} ${host}`);
      assert.equal((await res.json()).url, undefined);
      assert.deepEqual(calls, [], `${key} ${host}`);
    }
  }
});

test("POST /api/stripe/checkout: production refuses a test or empty key, even on travalbee.com", async () => {
  for (const key of [...TEST, ""]) {
    calls.length = 0;
    const res = await withEnv({ NODE_ENV: "production", STRIPE_SECRET_KEY: key }, () => POST(request(HOST)));
    assert.equal(res.status, 503, `"${key}"`);
    assert.deepEqual(calls, [], `"${key}"`);
  }
});

test("POST /api/stripe/checkout: outside production a live or missing key is refused before any call, on any host", async () => {
  for (const NODE_ENV of ["development", "test"]) {
    for (const host of ["localhost:3000", HOST]) {
      for (const STRIPE_SECRET_KEY of [...LIVE, ""]) {
        calls.length = 0;
        const env = { NODE_ENV, STRIPE_SECRET_KEY };
        const res = await withEnv(env, () => POST(request(host)));
        assert.equal(res.status, 503, `${JSON.stringify(env)} ${host}`);
        assert.equal((await res.json()).url, undefined);
        assert.deepEqual(calls, [], `${JSON.stringify(env)} ${host}`);
      }
    }
  }
});

test("POST /api/stripe/checkout: in development a test key works on localhost", async () => {
  for (const key of TEST) {
    calls.length = 0;
    const res = await withEnv({ NODE_ENV: "development", STRIPE_SECRET_KEY: key }, () => POST(request("localhost:3000")));
    assert.equal(res.status, 200, key);
    assert.ok(calls.includes("stripe.checkout.sessions.create"), key);
  }
});

test("rollback: CHECKOUT_ENABLED = false turns the route, the buttons and every key off", async () => {
  const source = readFileSync(new URL("../src/lib/checkout.ts", import.meta.url), "utf8");
  const flagged = source.replace(/CHECKOUT_ENABLED: boolean = true;/, "CHECKOUT_ENABLED: boolean = false;");
  assert.notEqual(flagged, source, "the constant is declared as `CHECKOUT_ENABLED: boolean = true;`");
  const dir = mkdtempSync(join(tmpdir(), "checkout-off-"));
  const file = join(dir, "checkout.ts");
  writeFileSync(file, flagged);
  const off = await import(pathToFileURL(file).href);
  assert.equal(off.CHECKOUT_ENABLED, false);
  assert.equal(off.CHECKOUT_UI_ENABLED, false);
  for (const [NODE_ENV, key, host] of [
    ["production", "rk_live_123", HOST], ["production", "sk_live_123", HOST],
    ["development", "sk_test_123", "localhost:3000"], ["test", "rk_test_123", "localhost:3000"],
  ]) {
    assert.equal(withEnvSync({ NODE_ENV, STRIPE_SECRET_KEY: key }, () => off.checkoutAllowed(host)), false, `${NODE_ENV} ${key}`);
  }
  // Control: the real module allows the first of those.
  assert.equal(withEnvSync({ NODE_ENV: "production", STRIPE_SECRET_KEY: "rk_live_123" }, () => checkoutAllowed(HOST)), true);
});

test("nothing that builds or deploys production, or the env template, sets the test flag", () => {
  const root = new URL("../", import.meta.url);
  const files = ["Dockerfile", "next.config.mjs", "package.json", ".env.local.example"];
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

// ─── The buy actions sit behind the switch ────────────────────────────────────

const page = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
const GATE = "CHECKOUT_UI_ENABLED";

/** Splits a JSX/string ternary `CHECKOUT_UI_ENABLED ? <on> : <off>` at its `:` (the one after the JSX or string). */
function ternary(src, separator) {
  const at = src.indexOf(`${GATE} ?`);
  assert.ok(at >= 0, "the page has a CHECKOUT_UI_ENABLED ? ... : ... branch");
  assert.equal(src.indexOf(`${GATE} ?`, at + 1), -1, "exactly one such branch");
  const rest = src.slice(at + GATE.length + 2);
  const cut = rest.indexOf(separator);
  assert.ok(cut > 0, "the ternary has a disabled branch");
  return { on: rest.slice(0, cut), off: rest.slice(cut) };
}

test("dashboard and itinerary: the plans link is only in the enabled branch, 'Coming Soon' only in the disabled one", () => {
  for (const rel of ["app/dashboard/page.tsx", "app/itinerary/page.tsx"]) {
    const { on, off } = ternary(page(rel), ") : (");
    assert.match(on, /href="\/pricing"/, `${rel} enabled`);
    assert.doesNotMatch(on, /disabled|Coming Soon/i, `${rel} enabled`);
    assert.match(off.slice(0, 400), /<button type="button" disabled[\s\S]*Coming Soon/, `${rel} disabled`);
    assert.doesNotMatch(off.slice(0, 400), /\/pricing/, `${rel} disabled`);
  }
});

test("curate: the notice ends with '.' when enabled and 'coming soon' only when disabled", () => {
  const { on, off } = ternary(page("app/curate/CurateClient.tsx"), " : ");
  assert.equal(on.trim(), '"."');
  assert.match(off, /^ : " \(paid plans are coming soon\)\."/);
});

test("pricing: every buy handler call and the sign-in-to-buy button come after the disabled early return", () => {
  const src = page("app/pricing/page.tsx");
  const gate = src.indexOf(`if (!${GATE}) {`);
  assert.ok(gate > 0, "the early return exists");
  const end = src.indexOf("\n    }", gate);
  const disabled = src.slice(gate, end);
  assert.match(disabled, /<button type="button" disabled[^>]*>Coming Soon<\/button>/);
  assert.doesNotMatch(disabled, /handleBuy|SignInButton|Buy Trip Pass|Subscribe/);
  const enabled = src.slice(end);
  assert.match(enabled, /Buy Trip Pass/);
  assert.match(enabled, /Sign in to buy/);
  assert.match(enabled, /onClick=\{\(\) => handleBuy\(plan\)\}/);
  // No other call site can bypass the gate.
  const calls = [...src.matchAll(/handleBuy\(/g)].map((m) => m.index);
  assert.equal(calls.length, 2, "the definition and one call");
  assert.ok(calls.every((i) => i < gate || i > end), "no call inside the disabled branch");
  assert.ok(src.indexOf("onClick={() => handleBuy(plan)}") > end, "the call is after the gate");
  // The handler is what reaches the checkout route.
  assert.match(src.slice(src.indexOf("async function handleBuy"), gate), /fetch\("\/api\/stripe\/checkout"/);
});

test("admin revenue: the 'payments are paused' hint only shows when checkout is off", () => {
  const src = page("components/admin/RevenueView.tsx");
  assert.match(src, /const PAUSED = CHECKOUT_UI_ENABLED \? undefined : "Payments are currently paused/);
});
