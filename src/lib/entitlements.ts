// Balances and reserve / commit / release. The database is passed in and there are no "@/" imports,
// so scripts/ tests can drive it with a fake. The app goes through src/lib/credits.ts.
//
// Nothing stores a balance: it is derived from what was bought and what was charged.
//   Free         CostLog rows in the last 30 days (src/lib/freeCredits.ts)
//   Trip Pass    TripPass.trips minus the TripCharge rows that name that pass
//   Subscription SUB_TRIPS_PER_MONTH minus the subscription TripCharge rows in the current month
import type { PrismaClient } from "@prisma/client";
import { freeCreditsRemaining, freeRefreshesAt, type Db } from "./freeCredits.ts";
import {
  SUBSCRIBED_STATUSES,
  SUB_TRIPS_PER_MONTH,
  allowanceWindow,
  chooseSource,
  maxDaysFor,
  type PlanName,
  type Refusal,
  type Source,
} from "./plans.ts";

/** How long an uncommitted charge holds a trip. Longer than any generation, so a crashed one frees itself. */
export const CHARGE_HOLD_MS = 15 * 60 * 1000;

/** Only these invoices pay for a subscription period. */
const PERIOD_INVOICE_REASONS = ["subscription_create", "subscription_cycle"];

/** Stripe charges a period after it has started, never before; this only absorbs clock noise. */
const PAID_TOLERANCE_MS = 60 * 60 * 1000;

/** Filter for the charges that use up a trip: not released, and committed or still in progress. */
export function countingCharge(now: Date) {
  return {
    releasedAt: null,
    OR: [{ committedAt: { not: null } }, { createdAt: { gt: new Date(now.getTime() - CHARGE_HOLD_MS) } }],
  };
}

/** Unused trips on each usable (not revoked, not expired) pass, soonest expiry first. */
export async function livePasses(db: Db, userIds: string[], now: Date) {
  const passes = await db.tripPass.findMany({
    where:   { userId: { in: userIds }, revokedAt: null, expiresAt: { gt: now } },
    orderBy: { expiresAt: "asc" },
    select:  { id: true, userId: true, trips: true, expiresAt: true },
  });
  if (passes.length === 0) return [];
  const charges = await db.tripCharge.findMany({
    where:  { passId: { in: passes.map((p) => p.id) }, ...countingCharge(now) },
    select: { passId: true },
  });
  return passes.map((p) => ({ ...p, remaining: Math.max(0, p.trips - charges.filter((c) => c.passId === p.id).length) }));
}

type SubscriptionRow = { id: string; status: string; currentPeriodStart: Date | null };

/**
 * Whether the current billing period has been paid for. Stripe moves the period on while the subscription
 * is still "active", before it charges, so the status alone is no proof. past_due never counts: it means
 * the latest invoice is unpaid, even if an older one has just been collected.
 */
async function periodIsPaid(db: Db, sub: SubscriptionRow): Promise<boolean> {
  if (sub.status === "past_due" || !sub.currentPeriodStart) return false;
  const invoice = await db.invoice.findFirst({
    where: {
      subscriptionId: sub.id,
      status:         "paid",
      billingReason:  { in: PERIOD_INVOICE_REASONS },
      paidAt:         { gte: new Date(sub.currentPeriodStart.getTime() - PAID_TOLERANCE_MS) },
    },
    orderBy: { paidAt: "desc" },
    select:  { amountPaid: true, amountRefunded: true },
  });
  // A 100% promotion code pays 0, which is not a refund.
  return !!invoice && (invoice.amountPaid === 0 || invoice.amountRefunded < invoice.amountPaid);
}

async function subscriptionAllowance(db: Db, userId: string, bonusCredits: number, createdAt: Date, now: Date) {
  const subs = await db.subscription.findMany({
    where:  { userId, status: { in: SUBSCRIBED_STATUSES } },
    select: { id: true, status: true, interval: true, currentPeriodStart: true, currentPeriodEnd: true, cancelAtPeriodEnd: true },
  });
  // A paid-up subscription wins over one whose renewal is failing; then the newest period.
  const [sub] = subs.sort(
    (a, b) =>
      Number(a.status === "past_due") - Number(b.status === "past_due") ||
      (b.currentPeriodStart?.getTime() ?? 0) - (a.currentPeriodStart?.getTime() ?? 0),
  );
  const plan: PlanName = sub?.interval === "year" ? "annual" : "monthly";

  // Unpaid or refunded: no plan trips, and nothing carried over from the month before.
  if (sub && !(await periodIsPaid(db, sub))) {
    return { plan, remaining: 0, refreshesAt: null, paymentPending: true };
  }

  // A subscriber without a subscription row (access granted by hand) counts months from sign-up.
  const window = allowanceWindow(
    sub?.currentPeriodStart
      ? { anchor: sub.currentPeriodStart, periodEnd: sub.currentPeriodEnd, cancelAtPeriodEnd: sub.cancelAtPeriodEnd, now }
      : { anchor: createdAt, now },
  );
  const counting = countingCharge(now);
  const used = await db.tripCharge.count({
    where: { userId, source: "subscription", createdAt: { gte: window.start }, ...counting },
  });
  return {
    plan,
    remaining:      Math.max(0, SUB_TRIPS_PER_MONTH + bonusCredits - used),
    refreshesAt:    window.refreshesAt,
    paymentPending: false,
  };
}

export type Entitlements = {
  isPremium:    boolean; // has a subscription
  plan:         PlanName;
  remaining:    number; // trips that can be used now, from all balances
  maxDays:      number;
  free:         number;
  subscription: number;
  pass:         number;
  refreshesAt:  Date | null; // next monthly allowance, or the next free trip once it is used
  passExpiresAt: Date | null; // soonest expiry among passes with trips left
  paymentPending: boolean; // subscriber whose current period is unpaid or refunded: no plan trips
};

export type ReadOptions = { tombstoneKey?: string | null; now?: Date };

async function readState(db: Db, userId: string, { tombstoneKey, now = new Date() }: ReadOptions) {
  const profile = await db.userProfile.findUnique({
    where:  { id: userId },
    select: { isPremium: true, bonusCredits: true, createdAt: true },
  });
  const subscriber = profile?.isPremium ?? false;
  const bonus = profile?.bonusCredits ?? 0;

  const passes = (await livePasses(db, [userId], now)).filter((p) => p.remaining > 0);
  const pass = passes.reduce((sum, p) => sum + p.remaining, 0);

  // bonusCredits stacks on whichever allowance the user is on, never on both: a subscriber has no free trip.
  let free = 0;
  let subscription = 0;
  let plan: PlanName = pass > 0 ? "trip_pass" : "free";
  let refreshesAt: Date | null = null;
  let paymentPending = false;

  if (subscriber) {
    const allowance = await subscriptionAllowance(db, userId, bonus, profile?.createdAt ?? now, now);
    ({ plan, refreshesAt, paymentPending, remaining: subscription } = allowance);
  } else {
    free = await freeCreditsRemaining(db, userId, bonus, tombstoneKey, now);
    if (free === 0) refreshesAt = await freeRefreshesAt(db, userId, bonus, tombstoneKey, now);
  }

  const entitlements: Entitlements = {
    isPremium: subscriber,
    plan,
    remaining: free + subscription + pass,
    maxDays:   maxDaysFor({ subscriber, pass }),
    free,
    subscription,
    pass,
    refreshesAt,
    passExpiresAt: passes[0]?.expiresAt ?? null,
    paymentPending,
  };
  return { entitlements, nextPassId: passes[0]?.id ?? null };
}

/** Current balances. Read-only, safe to call from any page. */
export async function getEntitlements(db: Db, userId: string, options: ReadOptions = {}): Promise<Entitlements> {
  return (await readState(db, userId, options)).entitlements;
}

export type Reservation =
  | { ok: true; source: Source }
  | { ok: false; reason: Refusal; balances: Entitlements }
  | { ok: false; reason: "duplicate" };

/**
 * Takes a trip for one generation, before any money is spent on it. The per-user advisory lock makes
 * "read the balance, write the charge" atomic. A free trip writes nothing here: its successful CostLog
 * is the charge, and the route's one-generation-at-a-time lock keeps it single.
 */
export async function reserveTrip(
  db: PrismaClient,
  { userId, requestId, days, ...options }: ReadOptions & { userId: string; requestId: string; days: number },
): Promise<Reservation> {
  const now = options.now ?? new Date();
  try {
    return await db.$transaction(async (tx): Promise<Reservation> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`;
      const { entitlements, nextPassId } = await readState(tx, userId, { ...options, now });
      const choice = chooseSource({ ...entitlements, subscriber: entitlements.isPremium }, days);
      if ("error" in choice) return { ok: false, reason: choice.error, balances: entitlements };
      if (choice.source !== "free") {
        await tx.tripCharge.create({
          data: { requestId, userId, source: choice.source, passId: choice.source === "pass" ? nextPassId : null, createdAt: now },
        });
      }
      return { ok: true, source: choice.source };
    });
  } catch (err) {
    // This requestId already holds a charge. It is not ours to release.
    if ((err as { code?: unknown } | null)?.code === "P2002") return { ok: false, reason: "duplicate" };
    throw err;
  }
}

/** Makes a reserved trip permanent. Retried once; if both fail the hold lapses and the trip comes back. */
export async function commitTrip(db: Db, userId: string, requestId: string): Promise<void> {
  const write = () =>
    db.tripCharge.updateMany({ where: { requestId, userId, releasedAt: null }, data: { committedAt: new Date() } });
  try {
    await write();
  } catch {
    await write();
  }
}

/** Gives a reserved trip back. Idempotent, and never undoes a committed one. */
export async function releaseTrip(db: Db, userId: string, requestId: string): Promise<void> {
  await db.tripCharge.updateMany({
    where: { requestId, userId, committedAt: null, releasedAt: null },
    data:  { releasedAt: new Date() },
  });
}
