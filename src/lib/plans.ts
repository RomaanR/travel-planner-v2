// The pricing rules: allowances, prices and the pure arithmetic around them. No imports, so client
// components, server code and the scripts/ tests can all load it.

export const FREE_TRIPS = 1; // per rolling 30 days
export const FREE_MAX_DAYS = 3;
export const PAID_MAX_DAYS = 7;
export const SUB_TRIPS_PER_MONTH = 3;
export const PASS_TRIPS = 2;
export const PASS_VALID_MONTHS = 12;

export const CURRENCY = "usd";

/** Amounts in cents. Checkout charges these and the pages display them. */
export const PLANS = {
  trip_pass: { name: "Trip Pass", amount: 499 },
  monthly:   { name: "Monthly", amount: 699, interval: "month" },
  annual:    { name: "Annual", amount: 4999, interval: "year" },
} as const;

export type PlanId = keyof typeof PLANS;
export type PlanName = "free" | PlanId;

// Shown wherever a subscriber has no plan trips because the current period is not paid for.
const ON_HOLD = "Your plan's trips are on hold until this period's payment is confirmed. Check Manage billing";
export const PAYMENT_PENDING_MESSAGE = `${ON_HOLD} on your dashboard.`;
/** For the dashboard and account page, which have the Manage billing link themselves. */
export const PAYMENT_PENDING_NOTE = `${ON_HOLD}.`;

/** Subscription statuses that give access. past_due keeps it while Stripe retries the card. */
export const SUBSCRIBED_STATUSES = ["active", "trialing", "past_due"];

export const formatPrice = (cents: number): string => `$${(cents / 100).toFixed(2)}`;

export const formatTripDate = (date: Date | string): string =>
  new Date(date).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });

// ─── Which balance pays for a trip ────────────────────────────────────────────

export type Source = "free" | "pass" | "subscription";
export type Refusal = "no_credits" | "upgrade_required";
export type Choice = { source: Source } | { error: Refusal };
export type Wallet = { subscriber: boolean; free: number; subscription: number; pass: number };

/** Subscribers use their subscription, then a pass. Everyone else: the free trip if it fits, then a pass. */
export function chooseSource(wallet: Wallet, days: number): Choice {
  if (days > PAID_MAX_DAYS) return { error: "upgrade_required" };
  if (wallet.subscriber) {
    if (wallet.subscription > 0) return { source: "subscription" };
    return wallet.pass > 0 ? { source: "pass" } : { error: "no_credits" };
  }
  if (days <= FREE_MAX_DAYS && wallet.free > 0) return { source: "free" };
  if (wallet.pass > 0) return { source: "pass" };
  return { error: days > FREE_MAX_DAYS ? "upgrade_required" : "no_credits" };
}

export function maxDaysFor({ subscriber, pass }: Pick<Wallet, "subscriber" | "pass">): number {
  return subscriber || pass > 0 ? PAID_MAX_DAYS : FREE_MAX_DAYS;
}

// ─── Dates ────────────────────────────────────────────────────────────────────

/** Calendar months in UTC, clamped to the end of a shorter month (31 Jan + 1 = 28 or 29 Feb). */
export function addMonthsUtc(date: Date, months: number): Date {
  const result = new Date(date);
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0)).getUTCDate();
  result.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return result;
}

const LONGEST_MONTH_MS = 32 * 24 * 60 * 60 * 1000;

export type WindowInput = {
  /** The subscription's current period start, or the account's creation date when there is no subscription. */
  anchor: Date;
  periodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  now: Date;
};

/**
 * The month whose charges count against a subscription allowance, computed when asked (no cron).
 * A monthly period is one window. A longer (annual) period is cut into months from its start.
 * Nothing refreshes past the period end until Stripe confirms the next period. Whether the period is
 * paid for is checked separately (entitlements.ts).
 */
export function allowanceWindow({ anchor, periodEnd, cancelAtPeriodEnd, now }: WindowInput): {
  start: Date;
  refreshesAt: Date | null;
} {
  const t = periodEnd ? Math.min(now.getTime(), periodEnd.getTime() - 1) : now.getTime();

  // Stripe's monthly periods are not always anchor + 1 calendar month (28 Feb to 31 Mar), so they
  // are never cut up: that would hand out a second allowance inside one paid month.
  const oneMonth = !!periodEnd && periodEnd.getTime() - anchor.getTime() <= LONGEST_MONTH_MS;
  let n = 0;
  if (!oneMonth || t < anchor.getTime()) {
    n = (new Date(t).getUTCFullYear() - anchor.getUTCFullYear()) * 12 + new Date(t).getUTCMonth() - anchor.getUTCMonth();
    while (addMonthsUtc(anchor, n).getTime() > t) n--;
  }

  const start = addMonthsUtc(anchor, n);
  let next: Date | null = oneMonth && n === 0 ? periodEnd! : addMonthsUtc(anchor, n + 1);
  if (periodEnd && next >= periodEnd) next = cancelAtPeriodEnd ? null : periodEnd;
  return { start, refreshesAt: next && next > now ? next : null };
}
