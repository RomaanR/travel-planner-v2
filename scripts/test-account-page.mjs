// /account page view-model (src/components/account/accountModel.ts) and the guards that keep the
// private page out of search results. Run: node --test scripts/test-account-page.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  creditsSummary, initialFromEmail, journeyCountText, planLabel, planRuleText, providerLabel,
} from "../src/components/account/accountModel.ts";
import robots from "../src/app/robots.ts";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("initialFromEmail: first letter or digit, upper-cased; '?' when there is none", () => {
  assert.equal(initialFromEmail("ana@example.com"), "A");
  assert.equal(initialFromEmail("  bob@example.com"), "B");
  assert.equal(initialFromEmail("_.+zed@example.com"), "Z");
  assert.equal(initialFromEmail("9lives@example.com"), "9");
  assert.equal(initialFromEmail("élodie@example.com"), "É");
  assert.equal(initialFromEmail("😀@example.com"), "?");
  assert.equal(initialFromEmail("@example.com"), "?");
  assert.equal(initialFromEmail(""), "?");
  assert.equal(initialFromEmail("   "), "?");
  assert.equal(initialFromEmail(null), "?");
  assert.equal(initialFromEmail(undefined), "?");
});

test("providerLabel: Google, email and password, and a neutral fallback", () => {
  assert.equal(providerLabel("google"), "Signed in with Google");
  assert.equal(providerLabel("password"), "Email and password");
  assert.equal(providerLabel(null), "Signed in");
  assert.equal(providerLabel("saml"), "Signed in");
});

test("planLabel", () => {
  assert.equal(planLabel(true), "Premium");
  assert.equal(planLabel(false), "Free");
});

test("creditsSummary: of-allowance, singular, zero, and bonus credits above the allowance", () => {
  assert.equal(creditsSummary(3, 5), "3 of 5 generations remaining");
  assert.equal(creditsSummary(1, 5), "1 of 5 generation remaining");
  assert.equal(creditsSummary(5, 5), "5 of 5 generations remaining");
  assert.equal(creditsSummary(0, 5), "No generations remaining");
  assert.equal(creditsSummary(-2, 5), "No generations remaining");
  assert.equal(creditsSummary(7, 5), "7 generations remaining");
  assert.equal(creditsSummary(4, 10), "4 of 10 generations remaining");
});

test("planRuleText: free is a rolling 30 days, premium resets per paid period; trip length follows the plan", () => {
  assert.equal(planRuleText(false, 5, 3), "5 free generations in any rolling 30 days. Trips of up to 3 days.");
  assert.equal(planRuleText(true, 10, 14), "10 generations with each paid billing period. Trips of up to 14 days.");
  assert.match(planRuleText(false, 5, 1), /up to 1 day\./);
});

test("journeyCountText", () => {
  assert.equal(journeyCountText(0), "No saved journeys yet");
  assert.equal(journeyCountText(-1), "No saved journeys yet");
  assert.equal(journeyCountText(1), "1 saved journey");
  assert.equal(journeyCountText(12), "12 saved journeys");
});

test("/account is private: robots disallows it, the sitemap omits it, the page is noindex", () => {
  const disallow = [].concat(robots().rules.disallow);
  assert.ok(disallow.includes("/account"), "robots.ts must disallow /account");
  assert.ok(!/["'`]\/account/.test(read("src/app/sitemap.ts")), "sitemap.ts must not list /account");
  const page = read("src/app/account/page.tsx");
  assert.match(page, /robots:\s*\{\s*index:\s*false/);
  assert.match(page, /export const dynamic = "force-dynamic"/);
});

test("navbar avatar links to /account instead of opening a menu", () => {
  const client = read("src/lib/auth-client.tsx");
  assert.match(client, /href="\/account"/);
  assert.match(client, /aria-label="Account"/);
  assert.ok(!/aria-haspopup/.test(client));
});
