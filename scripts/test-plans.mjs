// The pure pricing rules (src/lib/plans.ts): which balance pays for a trip, and the monthly windows.
// Run: node --test scripts/test-plans.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  FREE_MAX_DAYS, FREE_TRIPS, PAID_MAX_DAYS, PASS_TRIPS, PASS_VALID_MONTHS, PLANS, SUB_TRIPS_PER_MONTH,
  addMonthsUtc, allowanceWindow, chooseSource, formatPrice, maxDaysFor,
} from "../src/lib/plans.ts";

const at = (iso) => new Date(iso.length === 10 ? `${iso}T00:00:00.000Z` : iso);
const day = (date) => date?.toISOString().slice(0, 10) ?? null;

test("the locked tiers", () => {
  assert.deepEqual(
    [FREE_TRIPS, FREE_MAX_DAYS, PAID_MAX_DAYS, SUB_TRIPS_PER_MONTH, PASS_TRIPS, PASS_VALID_MONTHS],
    [1, 3, 7, 3, 2, 12],
  );
  assert.deepEqual([PLANS.trip_pass.amount, PLANS.monthly.amount, PLANS.annual.amount], [499, 699, 4999]);
  assert.deepEqual([PLANS.monthly.interval, PLANS.annual.interval], ["month", "year"]);
  assert.equal(formatPrice(PLANS.annual.amount), "$49.99");
});

test("the source file has no imports (safe to load in the browser)", () => {
  assert.doesNotMatch(readFileSync(new URL("../src/lib/plans.ts", import.meta.url), "utf8"), /^import /m);
});

const wallet = (over) => ({ subscriber: false, free: 0, subscription: 0, pass: 0, ...over });
const pick = (over, days) => {
  const choice = chooseSource(wallet(over), days);
  return choice.source ?? choice.error;
};

test("chooseSource: non-subscriber uses the free trip up to 3 days, then a pass", () => {
  assert.equal(pick({ free: 1 }, 1), "free");
  assert.equal(pick({ free: 1 }, 3), "free");
  assert.equal(pick({ free: 1, pass: 2 }, 3), "free", "free first");
  assert.equal(pick({ pass: 2 }, 3), "pass");
  assert.equal(pick({}, 3), "no_credits");
});

test("chooseSource: 4 to 7 days need a pass", () => {
  assert.equal(pick({ free: 1 }, 4), "upgrade_required");
  assert.equal(pick({}, 4), "upgrade_required");
  assert.equal(pick({ free: 1, pass: 1 }, 4), "pass");
  assert.equal(pick({ pass: 1 }, 7), "pass");
});

test("chooseSource: subscribers use the subscription, then a pass, and never an extra free trip", () => {
  assert.equal(pick({ subscriber: true, subscription: 3, pass: 2 }, 3), "subscription");
  assert.equal(pick({ subscriber: true, subscription: 1 }, 7), "subscription");
  assert.equal(pick({ subscriber: true, pass: 1, free: 1 }, 2), "pass");
  assert.equal(pick({ subscriber: true, free: 1 }, 2), "no_credits");
});

test("chooseSource: nothing covers more than 7 days", () => {
  assert.equal(pick({ subscriber: true, subscription: 3 }, 8), "upgrade_required");
  assert.equal(pick({ pass: 2 }, 8), "upgrade_required");
});

test("maxDaysFor", () => {
  assert.equal(maxDaysFor({ subscriber: false, pass: 0 }), 3);
  assert.equal(maxDaysFor({ subscriber: false, pass: 1 }), 7);
  assert.equal(maxDaysFor({ subscriber: true, pass: 0 }), 7);
});

test("addMonthsUtc clamps month ends, handles leap years and keeps the time", () => {
  assert.equal(day(addMonthsUtc(at("2027-01-31"), 1)), "2027-02-28");
  assert.equal(day(addMonthsUtc(at("2028-01-31"), 1)), "2028-02-29");
  assert.equal(day(addMonthsUtc(at("2027-01-31"), 3)), "2027-04-30");
  assert.equal(day(addMonthsUtc(at("2027-03-31"), -1)), "2027-02-28");
  assert.equal(day(addMonthsUtc(at("2028-02-29"), 12)), "2029-02-28");
  assert.equal(day(addMonthsUtc(at("2027-11-15"), 2)), "2028-01-15");
  assert.equal(addMonthsUtc(at("2027-01-31T23:30:00.000Z"), 1).toISOString(), "2027-02-28T23:30:00.000Z");
});

const window = (input) => {
  const w = allowanceWindow(input);
  return [day(w.start), day(w.refreshesAt)];
};

test("allowanceWindow: a monthly period is one window", () => {
  const period = { anchor: at("2027-01-31"), periodEnd: at("2027-02-28") };
  assert.deepEqual(window({ ...period, now: at("2027-02-15") }), ["2027-01-31", "2027-02-28"]);
});

test("allowanceWindow: a monthly period longer than anchor + 1 month does not refresh in the middle", () => {
  const period = { anchor: at("2027-02-28"), periodEnd: at("2027-03-31") };
  assert.deepEqual(window({ ...period, now: at("2027-03-29") }), ["2027-02-28", "2027-03-31"]);
});

test("allowanceWindow: an annual period refreshes monthly from its start, without drifting", () => {
  const period = { anchor: at("2027-01-31"), periodEnd: at("2028-01-31") };
  assert.deepEqual(window({ ...period, now: at("2027-02-27") }), ["2027-01-31", "2027-02-28"]);
  assert.deepEqual(window({ ...period, now: at("2027-02-28") }), ["2027-02-28", "2027-03-31"]);
  assert.deepEqual(window({ ...period, now: at("2027-03-31") }), ["2027-03-31", "2027-04-30"]);
  assert.deepEqual(window({ ...period, now: at("2028-01-15") }), ["2027-12-31", "2028-01-31"]);
});

test("allowanceWindow: annual from a leap day", () => {
  const period = { anchor: at("2028-02-29"), periodEnd: at("2029-02-28") };
  assert.deepEqual(window({ ...period, now: at("2028-03-30") }), ["2028-03-29", "2028-04-29"]);
  assert.deepEqual(window({ ...period, now: at("2029-02-27") }), ["2029-01-29", "2029-02-28"]);
});

test("allowanceWindow: nothing refreshes past the period end until the next period is known", () => {
  const monthly = { anchor: at("2027-01-10"), periodEnd: at("2027-02-10"), now: at("2027-03-20") };
  assert.deepEqual(window(monthly), ["2027-01-10", null]);
  const annual = { anchor: at("2027-01-10"), periodEnd: at("2028-01-10"), now: at("2028-03-20") };
  assert.deepEqual(window(annual), ["2027-12-10", null]);
});

test("allowanceWindow: a cancelled subscription has no refresh after its last window", () => {
  const monthly = { anchor: at("2027-01-10"), periodEnd: at("2027-02-10"), now: at("2027-01-20"), cancelAtPeriodEnd: true };
  assert.deepEqual(window(monthly), ["2027-01-10", null]);
  const annual = { anchor: at("2027-01-10"), periodEnd: at("2028-01-10"), cancelAtPeriodEnd: true };
  assert.deepEqual(window({ ...annual, now: at("2027-05-20") }), ["2027-05-10", "2027-06-10"]);
  assert.deepEqual(window({ ...annual, now: at("2027-12-20") }), ["2027-12-10", null]);
});

test("allowanceWindow: without a period it counts months from the anchor", () => {
  assert.deepEqual(window({ anchor: at("2026-05-20"), now: at("2027-03-19") }), ["2027-02-20", "2027-03-20"]);
});
