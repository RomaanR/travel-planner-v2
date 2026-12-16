// View-model helpers for the /account page, the dashboard balances and the navbar avatar. Kept free of
// "@/" imports and framework code so scripts/ tests can load it directly.
import { FREE_MAX_DAYS, FREE_TRIPS, PAYMENT_PENDING_NOTE, PLANS, formatTripDate, type PlanName } from "../../lib/plans.ts";

// Built from a string: the tsconfig has no explicit target, and a /u literal needs ES2015+.
const LETTER_OR_DIGIT = new RegExp("[\\p{L}\\p{N}]", "u");

/** Letter or digit shown in the square avatar: first letter/number of the address before the "@", "?" when there is none. */
export function initialFromEmail(email: string | null | undefined): string {
  const match = (email ?? "").split("@")[0].match(LETTER_OR_DIGIT);
  return match ? match[0].toUpperCase() : "?";
}

export function providerLabel(provider: string | null | undefined): string {
  if (provider === "google") return "Signed in with Google";
  if (provider === "password") return "Email and password";
  return "Signed in";
}

export function planLabel(plan: PlanName): string {
  if (plan === "free") return "Free plan";
  return plan === "trip_pass" ? PLANS.trip_pass.name : `${PLANS[plan].name} plan`;
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

export function tripsLeftText(trips: number): string {
  const left = Math.max(0, Math.floor(trips));
  return left === 0 ? "No trips left" : `${left} ${plural(left, "trip", "trips")} left`;
}

export type BalanceStatus = {
  isPremium:     boolean;
  plan:          PlanName;
  free:          number;
  subscription:  number;
  pass:          number;
  maxDays:       number;
  refreshesAt:   Date | null;
  passExpiresAt: Date | null;
  paymentPending: boolean;
};

export type BalanceRow = { label: string; value: string; note: string };

/** One row per balance the user holds: the subscription or the free trip, then any pass trips. */
export function balanceRows(s: BalanceStatus): BalanceRow[] {
  const rows: BalanceRow[] = [];
  const on = (date: Date | null, before: string) => (date ? `${before} ${formatTripDate(date)}. ` : "");

  if (s.isPremium) {
    rows.push({
      label: planLabel(s.plan),
      value: s.paymentPending ? "Trips on hold" : tripsLeftText(s.subscription),
      note:  s.paymentPending ? PAYMENT_PENDING_NOTE : `${on(s.refreshesAt, "Refreshes on")}Unused trips do not roll over.`,
    });
  } else {
    rows.push({
      label: "Free trip",
      value: tripsLeftText(s.free),
      note:  s.free === 0 && s.refreshesAt
        ? `Your next free trip is available on ${formatTripDate(s.refreshesAt)}.`
        : `${FREE_TRIPS} trip every 30 days, up to ${FREE_MAX_DAYS} days.`,
    });
  }
  if (s.pass > 0) {
    rows.push({
      label: PLANS.trip_pass.name,
      value: tripsLeftText(s.pass),
      note:  on(s.passExpiresAt, "Next expiry").trim(),
    });
  }
  return rows;
}

export function journeyCountText(count: number): string {
  if (count <= 0) return "No saved journeys yet";
  return `${count} saved ${plural(count, "journey", "journeys")}`;
}
