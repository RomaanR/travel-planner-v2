// Guards for the server-side auth wiring: nothing brings Clerk back, the admin gate goes through the
// facade's isAdmin, spend routes check revocation, and the facade exposes auth_time for re-authentication.
// Run: node --test scripts/test-auth-server-guards.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isAdmin, userFromCookies } from "../src/lib/auth.ts";
import { keyResolver, makeToken, PROD_ENV } from "./auth-test-helpers.mjs";

const token1 = await makeToken({ claims: { auth_time: 1_700_000_000 } });
const token2 = await makeToken();

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

// Clerk (and svix, used only for its webhook) was removed when Cognito replaced it.
const REMOVED = /(?:\bfrom|\bimport|\brequire)\s*\(?\s*["'](?:@clerk\/|svix(?=["'/]))/;

test("nothing under src/ imports @clerk or svix", () => {
  const offenders = readdirSync(path.join(ROOT, "src"), { recursive: true })
    .map((rel) => `src/${rel.replaceAll("\\", "/")}`)
    .filter((rel) => /\.(?:[cm]?js|tsx?)$/.test(rel) && REMOVED.test(read(rel)));
  assert.deepEqual(offenders, []);
});

test("package.json depends on neither @clerk nor svix", () => {
  const pkg = JSON.parse(read("package.json"));
  const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  assert.deepEqual(names.filter((n) => n.startsWith("@clerk/") || n === "svix"), []);
});

test("the Content-Security-Policy allows no Clerk host", () => {
  assert.doesNotMatch(read("next.config.mjs"), /clerk/i);
});

test("admin pages gate on the facade's isAdmin, not an inline ADMIN_USER_ID comparison", () => {
  for (const rel of ["src/app/admin/metrics/page.tsx", "src/app/stream-test/layout.tsx"]) {
    const src = read(rel);
    assert.match(src, /isAdmin\(userId\)\) notFound\(\)/, rel);
    assert.doesNotMatch(src, /ADMIN_USER_ID/, rel);
  }
});

test("spend and mutation routes ask for the revocation check", () => {
  for (const rel of [
    "src/app/actions/saveTrip.ts",
    "src/app/api/itinerary-stream/route.ts",
    "src/app/api/stripe/checkout/route.ts",
    "src/app/api/stripe/portal/route.ts",
    "src/app/api/trips/[id]/route.ts",
    "src/app/api/user/profile/route.ts",
    "src/app/api/account/delete/route.ts",
    "src/app/api/account/profile/route.ts",
    "src/app/api/account/password/route.ts",
  ]) {
    assert.match(read(rel), /checkRevoked:\s*true/, rel);
  }
});

test("isAdmin: trims ADMIN_USER_ID, rejects other users, signed-out and an unset admin", () => {
  const env = { ADMIN_USER_ID: "  owner-sub\n" };
  assert.equal(isAdmin("owner-sub", env), true);
  assert.equal(isAdmin("someone-else", env), false);
  assert.equal(isAdmin(null, env), false);
  assert.equal(isAdmin(undefined, env), false);
  assert.equal(isAdmin("", { ADMIN_USER_ID: "" }), false, "an unset admin id never matches an empty user id");
  assert.equal(isAdmin("owner-sub", {}), false);
});

test("facade: SessionUser carries auth_time (needed for Google re-authentication) and omits it when absent", async () => {
  const opts = { env: PROD_ENV, keyResolver };
  const withTime = await userFromCookies((n) => (n === "__Host-tb-id" ? token1 : undefined), opts);
  assert.equal(withTime?.authTime, 1_700_000_000);
  const without = await userFromCookies((n) => (n === "__Host-tb-id" ? token2 : undefined), opts);
  assert.ok(without);
  assert.equal("authTime" in without, false);
});

// Upstash's limiter analytics keeps every caller's id, IP or email hash with no expiry, which the
// privacy page does not allow for.
test("no rate limiter records its callers", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../src/lib/ratelimit.ts", import.meta.url), "utf8");
  const limiters = source.match(/new Ratelimit\(\{/g) ?? [];
  assert.ok(limiters.length > 0);
  assert.equal((source.match(/analytics:\s*false/g) ?? []).length, limiters.length);
  const privacy = readFileSync(new URL("../src/app/privacy/page.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(privacy, /security check records|record of those security checks/i);
});
