// /account page view-model (src/components/account/accountModel.ts) and the guards that keep the
// private page out of search results. Run: node --test scripts/test-account-page.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  balanceRows, initialFromEmail, journeyCountText, planLabel, providerLabel, tripsLeftText,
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

test("planLabel names the four plans", () => {
  assert.deepEqual(["free", "trip_pass", "monthly", "annual"].map(planLabel), ["Free plan", "Trip Pass", "Monthly plan", "Annual plan"]);
});

test("tripsLeftText: singular, plural and none", () => {
  assert.equal(tripsLeftText(3), "3 trips left");
  assert.equal(tripsLeftText(1), "1 trip left");
  assert.equal(tripsLeftText(0), "No trips left");
  assert.equal(tripsLeftText(-2), "No trips left");
});

const status = (over) => ({ isPremium: false, plan: "free", free: 1, subscription: 0, pass: 0, maxDays: 3, refreshesAt: null, passExpiresAt: null, paymentPending: false, ...over });
const when = new Date("2027-07-04T00:00:00Z");

test("balanceRows: the free trip, and the date it returns once used", () => {
  assert.deepEqual(balanceRows(status({})), [{ label: "Free trip", value: "1 trip left", note: "1 trip every 30 days, up to 3 days." }]);
  assert.equal(balanceRows(status({ free: 0, refreshesAt: when }))[0].note, "Your next free trip is available on 4 July 2027.");
});

test("balanceRows: a subscriber sees the plan's trips and refresh date, and pass trips separately with their expiry", () => {
  const rows = balanceRows(status({ isPremium: true, plan: "annual", free: 0, subscription: 2, pass: 2, refreshesAt: when, passExpiresAt: when }));
  assert.deepEqual(rows, [
    { label: "Annual plan", value: "2 trips left", note: "Refreshes on 4 July 2027. Unused trips do not roll over." },
    { label: "Trip Pass", value: "2 trips left", note: "Next expiry 4 July 2027." },
  ]);
  assert.equal(balanceRows(status({ isPremium: true, plan: "monthly", subscription: 0 }))[0].note, "Unused trips do not roll over.");
});

test("an unpaid renewal says so, on the account page, dashboard and planner", () => {
  const [row] = balanceRows(status({ isPremium: true, plan: "monthly", subscription: 0, paymentPending: true }));
  assert.equal(row.value, "Trips on hold");
  assert.equal(row.note, "Your plan's trips are on hold until this period's payment is confirmed. Check Manage billing.");
  assert.match(read("src/app/dashboard/page.tsx"), /credit\.paymentPending \? "Payment pending"/);
  assert.match(read("src/app/curate/page.tsx"), /paymentPending=\{paymentPending\}/);
  assert.match(read("src/app/curate/CurateClient.tsx"), /paymentPending \? PAYMENT_PENDING_MESSAGE/);
});

test("terms: only a full refund or an open or lost dispute removes a pass's trips", () => {
  assert.match(
    read("src/app/terms/page.tsx").replace(/\s+/g, " "),
    /A fully refunded Trip Pass, or one with an open or lost payment dispute, loses its unused trips\./,
  );
});

const PAGES = ["src/app/pricing/page.tsx", "src/app/pricing/layout.tsx", "src/content/faqs.ts", "src/app/itinerary/page.tsx", "src/app/dashboard/page.tsx"];

test("copy: the perks that do not exist and the unlimited promise are gone", () => {
  for (const page of PAGES) {
    assert.doesNotMatch(read(page), /Dedicated Concierge|Advanced Transit|unlimited|Pay once|Standard Transit|Standard Routing|14 days/i, page);
  }
});

test("pricing: auto-renewal is stated, subscribers manage in the portal and can still buy a pass", () => {
  const page = read("src/app/pricing/page.tsx");
  assert.equal(page.match(/Renews automatically at/g).length, 2);
  assert.match(page, /subscription && plan !== "trip_pass"/);
  assert.match(page, /href="\/api\/stripe\/portal"/);
  for (const plan of ["trip_pass", "monthly", "annual"]) assert.ok(page.includes(`"${plan}"`), plan);
});

test("copy: deleting an account says unused pass trips are forfeited", () => {
  for (const file of ["src/components/account/AccountView.tsx", "src/components/auth/DeleteAccountDialog.tsx"]) {
    assert.match(read(file), /Trip Pass trips,? (are )?forfeited/, file);
  }
});

test("copy: the dashboard has no HTML entity inside a JavaScript string", () => {
  assert.doesNotMatch(read("src/app/dashboard/page.tsx"), /["`][^"`<>\n]*&apos;[^"`<>\n]*["`]/);
});

test("the planners take the trip length from the profile, and the client caps stored requests at 7 days", () => {
  for (const form of ["src/components/CurationForm.tsx", "src/components/TailorForm.tsx"]) {
    assert.match(read(form), /setMaxDays\(data\.maxDays\)/, form);
    assert.doesNotMatch(read(form), /\b14\b\)|isPremium/, form);
  }
  assert.match(read("src/components/CurationForm.tsx"), /readPlannerPrefill\([^;]*PAID_MAX_DAYS\)/);
  assert.match(read("src/app/itinerary/page.tsx"), /max\(PAID_MAX_DAYS\)/);
  assert.match(read("src/app/itinerary/page.tsx"), /\{paywalled\.message\}/, "shows the server's reason");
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
