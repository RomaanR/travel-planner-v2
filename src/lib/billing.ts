import type Stripe from "stripe";
import type { Prisma } from "@prisma/client";
import { logEvent, reportError } from "@/lib/log";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/db";
import { CURRENCY, PASS_TRIPS, PASS_VALID_MONTHS, PLANS, SUBSCRIBED_STATUSES, addMonthsUtc } from "@/lib/plans";

// ─── Billing service ──────────────────────────────────────────────────────────
// Stripe is the source of truth. Each handler below runs in two phases:
//   1. prepare — read the CURRENT object from the Stripe API (never trust the
//      event payload's snapshot, which may be older than an event already applied)
//   2. write   — a function applied inside the webhook's DB transaction, together
//      with the StripeEvent idempotency row. Either everything commits or nothing.
// This makes delivery order irrelevant and retries safe.

// A second checkout is refused while any of these exist (unpaid → send to portal).
export const BLOCKING_SUBSCRIPTION_STATUSES = [...SUBSCRIBED_STATUSES, "unpaid"];

type Tx = Prisma.TransactionClient;
export type BillingWrite = (tx: Tx) => Promise<void>;
const noop: BillingWrite = async () => {};

type Ref = string | { id: string } | null | undefined;
const refId = (ref: Ref): string | null => (typeof ref === "string" ? ref : ref?.id ?? null);
const toDate = (seconds: number | null | undefined) => (seconds ? new Date(seconds * 1000) : null);

export function hasPremiumStatus(status: string): boolean {
  return SUBSCRIBED_STATUSES.includes(status);
}

function reportUnlinked(kind: string, stripeId: string) {
  // Not retryable — the object carries no way back to a TravalBee user. Alert and move on.
  reportError(new Error(`Stripe ${kind} ${stripeId} has no linked TravalBee user`), { where: "billing" });
}

/** User id for a Stripe object (the metadata key is still named clerkUserId; renamed when Stripe is redone): metadata first, then our customer link, then the Stripe customer. */
async function resolveUserId(
  metadata: Stripe.Metadata | null | undefined,
  customerId: string | null,
): Promise<string | null> {
  if (metadata?.clerkUserId) return metadata.clerkUserId;
  if (!customerId) return null;

  const profile = await prisma.userProfile.findUnique({
    where:  { stripeCustomerId: customerId },
    select: { id: true },
  });
  if (profile) return profile.id;

  const customer = await stripe.customers.retrieve(customerId);
  if (customer.deleted) return null;
  return customer.metadata?.clerkUserId ?? null;
}

/** Recompute isPremium from the user's subscriptions. Trip balances are derived, not stored (entitlements.ts). */
async function applyPremiumState(tx: Tx, userId: string, customerId: string): Promise<void> {
  const subs      = await tx.subscription.findMany({ where: { userId }, select: { status: true } });
  const isPremium = subs.some((s) => hasPremiumStatus(s.status));
  const profile   = await tx.userProfile.findUnique({ where: { id: userId } });

  if (!profile) {
    // No profile and nothing active (e.g. the account was deleted and its
    // subscription cancelled) — don't recreate a profile for that user.
    if (!isPremium) return;
    await tx.userProfile.create({ data: { id: userId, isPremium, stripeCustomerId: customerId } });
    return;
  }

  const data: Prisma.UserProfileUpdateInput = {};
  if (!profile.stripeCustomerId) data.stripeCustomerId = customerId;
  if (profile.isPremium !== isPremium) data.isPremium = isPremium;
  if (Object.keys(data).length > 0) {
    await tx.userProfile.update({ where: { id: userId }, data });
  }
}

// ─── Subscription ─────────────────────────────────────────────────────────────

export async function prepareSubscriptionSync(subscriptionId: string): Promise<BillingWrite> {
  const sub        = await stripe.subscriptions.retrieve(subscriptionId);
  const customerId = refId(sub.customer);
  const userId     = await resolveUserId(sub.metadata, customerId);
  if (!userId || !customerId) {
    reportUnlinked("subscription", sub.id);
    return noop;
  }

  // Since API 2025-03-31 the billing period lives on the subscription item.
  const item = sub.items.data[0];
  const data = {
    userId,
    stripeCustomerId:   customerId,
    status:             sub.status,
    priceId:            item?.price?.id ?? null,
    interval:           item?.price?.recurring?.interval ?? null,
    cancelAtPeriodEnd:  sub.cancel_at_period_end,
    currentPeriodStart: toDate(item?.current_period_start),
    currentPeriodEnd:   toDate(item?.current_period_end),
    canceledAt:         toDate(sub.canceled_at),
    endedAt:            toDate(sub.ended_at),
  };

  return async (tx) => {
    await tx.subscription.upsert({ where: { id: sub.id }, create: { id: sub.id, ...data }, update: data });
    await applyPremiumState(tx, userId, customerId);
  };
}

// ─── Invoice (payment record) ─────────────────────────────────────────────────

export async function prepareInvoiceSync(invoiceId: string): Promise<BillingWrite> {
  const invoice = await stripe.invoices.retrieve(invoiceId);

  // Since API 2025-03-31 the subscription link moved from invoice.subscription_details
  // to invoice.parent.subscription_details.
  const subDetails     = invoice.parent?.subscription_details ?? null;
  const subscriptionId = refId(subDetails?.subscription);
  if (!subscriptionId) return noop; // not a subscription invoice — nothing we sell

  const subscriptionWrite = await prepareSubscriptionSync(subscriptionId);
  const customerId        = refId(invoice.customer);
  const userId            = await resolveUserId(subDetails?.metadata, customerId);
  if (!userId) {
    reportUnlinked("invoice", invoice.id);
    return subscriptionWrite;
  }

  const paidAt = toDate(invoice.status_transitions?.paid_at);
  const data = {
    userId,
    subscriptionId,
    status:           invoice.status ?? "draft",
    billingReason:    invoice.billing_reason ?? null,
    currency:         invoice.currency,
    amountDue:        invoice.amount_due,
    amountPaid:       invoice.amount_paid,
    paidAt,
    hostedInvoiceUrl: invoice.hosted_invoice_url ?? null,
  };
  return async (tx) => {
    await subscriptionWrite(tx);
    await tx.invoice.upsert({ where: { id: invoice.id }, create: { id: invoice.id, ...data }, update: {} });
    // Paid is final: a slower handler holding an older, unpaid read must not undo it.
    await tx.invoice.updateMany({
      where: { id: invoice.id, ...(data.status === "paid" ? {} : { status: { not: "paid" } }) },
      data,
    });
  };
}

// ─── Trip Pass ────────────────────────────────────────────────────────────────

type PassSync = { userId: string | null; write: BillingWrite };

// Dispute outcomes that leave the money with us. Anything else (open or lost) takes the pass back;
// "prevented" does neither (a refund that comes with it is caught as a refund).
const DISPUTE_WON = ["won", "warning_closed"];
const DISPUTE_HARMLESS = [...DISPUTE_WON, "prevented"];

/**
 * Writes a Trip Pass from the CURRENT state of its payment, so purchase, refund and dispute events can
 * arrive in any order, any number of times. Null when the payment is not a Trip Pass.
 *
 * Each change is a conditional update, so a slower handler holding an older read cannot undo a newer
 * one: refunded amounts only grow, a refund revocation is final, and only a won dispute lifts a
 * dispute revocation.
 */
export async function preparePassSync(paymentIntentId: string): Promise<PassSync | null> {
  const intent = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ["latest_charge"] });
  if (intent.metadata?.kind !== "trip_pass") return null;

  const userId = intent.metadata.clerkUserId;
  if (!userId) {
    reportUnlinked("payment", intent.id);
    return { userId: null, write: noop };
  }
  if (intent.status !== "succeeded") return { userId, write: noop }; // nothing was paid
  const charge = intent.latest_charge;
  // Without the charge the refund state is unknown: fail, so Stripe retries.
  if (!charge || typeof charge === "string") throw new Error(`PaymentIntent ${intent.id} came without its charge`);

  // The price check gates creating a pass only: a later price change must not stop refunds of old ones.
  const matchesPlan = intent.currency === CURRENCY && intent.amount_received === PLANS.trip_pass.amount;
  const disputes = (await stripe.disputes.list({ payment_intent: intent.id, limit: 100 })).data;
  const disputed = disputes.some((d) => !DISPUTE_HARMLESS.includes(d.status));
  const won = disputes.length > 0 && disputes.every((d) => DISPUTE_WON.includes(d.status));
  const purchasedAt = new Date(charge.created * 1000);
  const id = intent.id;

  return {
    userId,
    write: async (tx) => {
      if (matchesPlan) {
        await tx.tripPass.upsert({
          where:  { id },
          create: {
            id,
            userId,
            trips:      PASS_TRIPS,
            amountPaid: intent.amount_received,
            currency:   intent.currency,
            purchasedAt,
            expiresAt:  addMonthsUtc(purchasedAt, PASS_VALID_MONTHS),
          },
          update: {},
        });
      } else if (!(await tx.tripPass.findUnique({ where: { id }, select: { id: true } }))) {
        reportError(new Error(`Trip Pass payment ${id} does not match the plan price: not granted`), { where: "billing" });
        return;
      }

      await tx.tripPass.updateMany({
        where: { id, amountRefunded: { lt: charge.amount_refunded } },
        data:  { amountRefunded: charge.amount_refunded },
      });

      if (charge.refunded) { // true once amount_refunded === amount; a partial refund is recorded only
        await tx.tripPass.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: "refund" } });
        await tx.tripPass.updateMany({ where: { id, revokedReason: "dispute" }, data: { revokedReason: "refund" } });
      } else if (disputed) {
        await tx.tripPass.updateMany({ where: { id, revokedAt: null }, data: { revokedAt: new Date(), revokedReason: "dispute" } });
      } else if (won) {
        await tx.tripPass.updateMany({ where: { id, revokedReason: "dispute" }, data: { revokedAt: null, revokedReason: null } });
      }
    },
  };
}

// ─── Checkout ─────────────────────────────────────────────────────────────────

export async function prepareCheckoutCompleted(session: Stripe.Checkout.Session): Promise<BillingWrite> {
  if (session.mode === "payment") {
    const paymentIntentId = refId(session.payment_intent);
    if (session.payment_status !== "paid" || !paymentIntentId) return noop;
    return (await preparePassSync(paymentIntentId))?.write ?? noop;
  }
  if (session.mode !== "subscription") return noop;

  // The invoice sync covers the subscription too. invoice.paid usually arrives
  // as well; both paths are idempotent, so whichever lands first grants access.
  const invoiceId = refId(session.invoice);
  if (invoiceId) return prepareInvoiceSync(invoiceId);

  const subscriptionId = refId(session.subscription);
  if (subscriptionId) return prepareSubscriptionSync(subscriptionId);

  return noop;
}

// ─── Refunds and disputes ─────────────────────────────────────────────────────

async function invoiceIdForPaymentIntent(paymentIntentId: string | null): Promise<string | null> {
  if (!paymentIntentId) return null;
  const payments = await stripe.invoicePayments.list({
    payment: { type: "payment_intent", payment_intent: paymentIntentId },
    limit:   1,
  });
  return refId(payments.data[0]?.invoice);
}

export async function prepareChargeRefunded(charge: Stripe.Charge): Promise<BillingWrite> {
  const paymentIntentId = refId(charge.payment_intent);
  if (!paymentIntentId) return noop;

  const pass = await preparePassSync(paymentIntentId);
  if (pass) return pass.write;

  const invoiceId = await invoiceIdForPaymentIntent(paymentIntentId);
  if (!invoiceId) return noop;
  const invoiceWrite = await prepareInvoiceSync(invoiceId);

  // A full refund of the current period's invoice withdraws its trips (derived in entitlements.ts).
  // Access itself follows the subscription — cancel it in Stripe to end it.
  return async (tx) => {
    await invoiceWrite(tx);
    // Only ever upwards: an older partial-refund event must not undo a later full one.
    await tx.invoice.updateMany({
      where: { id: invoiceId, amountRefunded: { lt: charge.amount_refunded } },
      data:  { amountRefunded: charge.amount_refunded },
    });
  };
}

export async function prepareDispute(dispute: Stripe.Dispute): Promise<BillingWrite> {
  const chargeId        = refId(dispute.charge);
  const paymentIntentId = refId(dispute.payment_intent);
  const pass            = paymentIntentId ? await preparePassSync(paymentIntentId) : null;
  const invoiceId       = pass ? null : await invoiceIdForPaymentIntent(paymentIntentId);
  const invoice         = invoiceId
    ? await prisma.invoice.findUnique({ where: { id: invoiceId }, select: { userId: true } })
    : null;

  logEvent("stripe_dispute", { disputeId: dispute.id, status: dispute.status, reason: dispute.reason }, "warn");

  const data = {
    userId:    pass?.userId ?? invoice?.userId ?? null,
    invoiceId,
    chargeId:  chargeId ?? "",
    amount:    dispute.amount,
    currency:  dispute.currency,
    reason:    dispute.reason,
    status:    dispute.status,
  };

  return async (tx) => {
    await pass?.write(tx);
    await tx.dispute.upsert({ where: { id: dispute.id }, create: { id: dispute.id, ...data }, update: data });
  };
}
