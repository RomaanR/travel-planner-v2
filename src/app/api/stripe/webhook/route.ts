import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { reportError } from "@/lib/log";
import { readBodyLimited } from "@/lib/readBody";
import type Stripe from "stripe";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/db";
import {
  type BillingWrite,
  prepareChargeRefunded,
  prepareCheckoutCompleted,
  prepareDispute,
  prepareInvoiceSync,
  prepareSubscriptionSync,
} from "@/lib/billing";

// Stripe requires the raw body for signature verification — Next.js would
// parse it as JSON by default, breaking the HMAC check.
export const runtime = "nodejs";

// Events to enable on the Stripe webhook endpoint (Dashboard → Developers → Webhooks):
//   checkout.session.completed
//   customer.subscription.created | customer.subscription.updated | customer.subscription.deleted
//   invoice.paid | invoice.payment_failed
//   charge.refunded
//   charge.dispute.created | charge.dispute.updated | charge.dispute.closed
//
// invoice.paid (not invoice.payment_succeeded) also fires for $0 invoices,
// e.g. 100%-off promotion codes.
async function prepare(event: Stripe.Event): Promise<BillingWrite | null> {
  switch (event.type) {
    case "checkout.session.completed":
      return prepareCheckoutCompleted(event.data.object);

    case "customer.subscription.created":
    case "customer.subscription.updated":
    case "customer.subscription.deleted":
      return prepareSubscriptionSync(event.data.object.id);

    case "invoice.paid":
    case "invoice.payment_failed":
      return prepareInvoiceSync(event.data.object.id);

    case "charge.refunded":
      return prepareChargeRefunded(event.data.object);

    case "charge.dispute.created":
    case "charge.dispute.updated":
    case "charge.dispute.closed":
      return prepareDispute(event.data.object);

    default:
      return null; // not an event we act on
  }
}

const isUniqueViolation = (err: unknown): err is Prisma.PrismaClientKnownRequestError =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

// Only a unique violation on the StripeEvent row means "already processed".
// Any other one is a race with another writer (see below).
function isDuplicateEvent(err: unknown): boolean {
  if (!isUniqueViolation(err)) return false;
  const target = err.meta?.target;
  const fields = Array.isArray(target) ? target : typeof target === "string" ? [target] : [];
  return fields.some((f) => String(f).includes("stripeEventId"));
}

const MAX_WEBHOOK_BODY_BYTES = 512 * 1024;

export async function POST(req: Request) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) {
    console.error("[stripe/webhook] STRIPE_WEBHOOK_SECRET is not set");
    return NextResponse.json({ error: "Webhook not configured" }, { status: 500 });
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  }
  // The raw body is needed for the signature check; Stripe events are a few KB, so cap it.
  const body = await readBodyLimited(req, MAX_WEBHOOK_BODY_BYTES);
  if (body === null) {
    return NextResponse.json({ error: "Payload too large" }, { status: 413 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, signature, secret);
  } catch (err) {
    console.error("[stripe/webhook] Signature verification failed:", err);
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }

  // Test-mode events are processed only when NODE_ENV is exactly "development" or "test" (local
  // `stripe listen`). Everywhere else, including an unset or misspelled NODE_ENV, anything that is not
  // explicitly live is acknowledged and ignored before any database work: a test event (from a forgotten
  // test endpoint pointing here) must never write a plan or a pass into the live database.
  const relaxed = process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test";
  if (!relaxed && event.livemode !== true) {
    return NextResponse.json({ received: true, ignored: true });
  }

  // ── Idempotency ──────────────────────────────────────────────────────────────
  // The StripeEvent row is written in the SAME transaction as the event's effects,
  // so it exists only if they committed. A crash or timeout mid-processing leaves
  // no row, and Stripe's retry processes the event again.
  const alreadyProcessed = await prisma.stripeEvent.findUnique({
    where:  { stripeEventId: event.id },
    select: { id: true },
  });
  if (alreadyProcessed) {
    return NextResponse.json({ received: true, duplicate: true });
  }

  try {
    const write = await prepare(event);
    if (!write) return NextResponse.json({ received: true });

    const apply = () =>
      prisma.$transaction(async (tx) => {
        await tx.stripeEvent.create({ data: { stripeEventId: event.id, type: event.type } });
        await write(tx);
      });
    try {
      await apply();
    } catch (err) {
      // Two events can create the same row at once (a new Trip Pass, a profile created at sign-in). The
      // transaction rolled back and the row now exists, so one more attempt applies this event to it.
      if (!isUniqueViolation(err) || isDuplicateEvent(err)) throw err;
      await apply();
    }
  } catch (err) {
    // A concurrent delivery of the same event committed first — nothing left to do.
    if (isDuplicateEvent(err)) {
      return NextResponse.json({ received: true, duplicate: true });
    }
    reportError(err, { where: "stripe/webhook", stripeEventType: event.type, stripeEventId: event.id });
    // 500 → Stripe retries with backoff for up to 3 days.
    return NextResponse.json({ error: "Processing failed" }, { status: 500 });
  }

  return NextResponse.json({ received: true });
}
