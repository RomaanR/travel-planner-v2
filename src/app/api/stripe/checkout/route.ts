import { getCurrentUser } from "@/lib/auth";
import { NextResponse } from "next/server";
import { z } from "zod";
import { stripe } from "@/lib/stripe";
import { prisma } from "@/lib/db";
import { BLOCKING_SUBSCRIPTION_STATUSES } from "@/lib/billing";
import { appBaseUrl } from "@/lib/appUrl";
import { checkoutAllowed } from "@/lib/checkout";
import { checkoutRatelimit } from "@/lib/ratelimit";
import { readBodyLimited } from "@/lib/readBody";
import { CURRENCY, PLANS, type PlanId } from "@/lib/plans";

const PORTAL_URL = "/api/stripe/portal";

const CheckoutSchema = z.object({ plan: z.enum(["trip_pass", "monthly", "annual"]) });

function alreadySubscribed() {
  return NextResponse.json(
    { error: "already_subscribed", message: "You already have a subscription.", portalUrl: PORTAL_URL },
    { status: 409 },
  );
}

/** One Stripe customer per user, created once and reused for every checkout. */
async function getOrCreateCustomerId(userId: string, email: string, existing: string | null): Promise<string> {
  if (existing) return existing;

  // The idempotency key makes concurrent first checkouts resolve to the same customer.
  const customer = await stripe.customers.create(
    {
      email:    email || undefined,
      metadata: { clerkUserId: userId },
    },
    { idempotencyKey: `travalbee-customer-${userId}` },
  );

  await prisma.userProfile.upsert({
    where:  { id: userId },
    create: { id: userId, stripeCustomerId: customer.id },
    update: { stripeCustomerId: customer.id },
  });
  return customer.id;
}

/**
 * Prices are sent inline from src/lib/plans.ts, so there are no price ids to configure. clerkUserId goes
 * in the session metadata AND on the object that outlives it (subscription or PaymentIntent), so it
 * reaches every later invoice, refund and dispute event.
 */
function sessionParams(plan: PlanId, userId: string, customerId: string, baseUrl: string) {
  const { name, amount } = PLANS[plan];
  const price = { currency: CURRENCY, unit_amount: amount, product_data: { name: `TravalBee ${name}` } };
  const common = {
    customer:             customerId,
    client_reference_id:  userId,
    payment_method_types: ["card" as const],
    cancel_url:           `${baseUrl}/pricing?cancelled=1`,
  };

  if (plan === "trip_pass") {
    const metadata = { clerkUserId: userId, kind: "trip_pass" };
    return {
      ...common,
      mode:                "payment" as const,
      line_items:          [{ price_data: price, quantity: 1 }],
      success_url:         `${baseUrl}/dashboard?purchased=trip_pass`,
      metadata,
      payment_intent_data: { metadata },
    };
  }
  return {
    ...common,
    mode:                  "subscription" as const,
    line_items:            [{ price_data: { ...price, recurring: { interval: PLANS[plan].interval } }, quantity: 1 }],
    success_url:           `${baseUrl}/dashboard?subscribed=1`,
    metadata:              { clerkUserId: userId },
    subscription_data:     { metadata: { clerkUserId: userId } },
    allow_promotion_codes: true,
  };
}

export async function POST(req: Request) {
  // First thing: while checkout is refused (switched off, or a live key outside production) nothing may
  // reach Stripe or the database.
  if (!checkoutAllowed(req.headers.get("host"))) {
    return NextResponse.json({ error: "Paid plans are coming soon. Checkout is not available yet." }, { status: 503 });
  }

  const user = await getCurrentUser({ checkRevoked: true });
  if (!user) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { userId, email } = user;

  const { success: withinLimit } = await checkoutRatelimit.limit(userId);
  if (!withinLimit) {
    return NextResponse.json({ error: "Too many attempts. Please try again shortly." }, { status: 429 });
  }

  let body: unknown = null;
  try { body = JSON.parse((await readBodyLimited(req, 1024)) ?? ""); }
  catch { /* refused below */ }
  const parsed = CheckoutSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Please choose a plan." }, { status: 400 });
  }
  const { plan } = parsed.data;
  const subscribing = plan !== "trip_pass"; // a subscriber may still buy a pass

  try {
    // Refuse a second subscription. Check our mirror first, then Stripe itself,
    // because webhooks for a subscription started moments ago may not have arrived.
    if (subscribing) {
      const localActive = await prisma.subscription.findFirst({
        where:  { userId, status: { in: BLOCKING_SUBSCRIPTION_STATUSES } },
        select: { id: true },
      });
      if (localActive) return alreadySubscribed();
    }

    const profile    = await prisma.userProfile.findUnique({ where: { id: userId } });
    const customerId = await getOrCreateCustomerId(userId, email, profile?.stripeCustomerId ?? null);

    if (subscribing) {
      const remote = await stripe.subscriptions.list({ customer: customerId, status: "all", limit: 20 });
      if (remote.data.some((s) => BLOCKING_SUBSCRIPTION_STATUSES.includes(s.status))) {
        return alreadySubscribed();
      }
    }

    const session = await stripe.checkout.sessions.create(sessionParams(plan, userId, customerId, appBaseUrl()));

    return NextResponse.json({ url: session.url });
  } catch (err) {
    // Log the Stripe detail server-side; never return it to the browser.
    console.error("[stripe/checkout]", err);
    return NextResponse.json({ error: "Checkout failed. Please try again." }, { status: 500 });
  }
}
