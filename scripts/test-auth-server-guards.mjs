// Guards for the server-side Clerk -> Cognito swap: none of the swapped server files may import Clerk,
// the admin gate goes through the facade's isAdmin, and the facade exposes auth_time for re-authentication.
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

/** Every server-side file this migration step moved off Clerk. */
const SWAPPED = [
  "src/app/actions/saveTrip.ts",
  "src/app/admin/metrics/page.tsx",
  "src/app/api/generations/[id]/route.ts",
  "src/app/api/itinerary-stream/route.ts",
  "src/app/api/stripe/checkout/route.ts",
  "src/app/api/stripe/portal/route.ts",
  "src/app/api/trips/route.ts",
  "src/app/api/trips/[id]/route.ts",
  "src/app/api/user/profile/route.ts",
  "src/app/api/account/delete/route.ts",
  "src/app/curate/page.tsx",
  "src/app/dashboard/page.tsx",
  "src/app/stream-test/layout.tsx",
  "src/app/trips/page.tsx",
  "src/app/trips/[id]/page.tsx",
  "src/lib/credits.ts",
  "src/lib/freeCredits.ts",
  "src/lib/accountDeletion.ts",
  "src/lib/accountDeletionCore.ts",
  "src/lib/account/deleteAccountHandler.ts",
  "src/lib/saveToken.ts",
  "src/app/api/cron/cleanup/route.ts",
];

test("swapped server files do not import Clerk", () => {
  for (const rel of SWAPPED) {
    assert.doesNotMatch(read(rel), /@clerk/, `${rel} still mentions @clerk`);
  }
});

test("no server-side file under src/ imports Clerk except the webhook and the client/edge files owned by other steps", () => {
  const allowed = new Set([
    "src/app/api/webhooks/clerk/route.ts",
    "src/lib/auth-client.tsx", "src/app/layout.tsx", "src/app/itinerary/page.tsx", "src/app/pricing/page.tsx",
    "src/app/sw.ts", "src/middleware.ts",
  ]);
  const offenders = [];
  const walk = (dir) => {
    for (const entry of readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (/\.(ts|tsx)$/.test(entry.name) && !rel.startsWith("src/components/") && !allowed.has(rel) && /from\s+["']@clerk/.test(read(rel))) offenders.push(rel);
    }
  };
  walk("src");
  assert.deepEqual(offenders, []);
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
