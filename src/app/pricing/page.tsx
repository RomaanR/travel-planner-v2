"use client";

export const dynamic = "force-dynamic";

import { Suspense, useState, useEffect } from "react";
import { motion } from "framer-motion";
import { Check, Loader2 } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { useAuth, SignInButton } from "@/lib/auth-client";
import Navbar from "@/components/Navbar";
import Link from "next/link";
import BackButton from "@/components/BackButton";
import SiteFooter from "@/components/SiteFooter";
import { CHECKOUT_UI_ENABLED } from "@/lib/checkout";
import {
  FREE_MAX_DAYS, FREE_TRIPS, PAID_MAX_DAYS, PASS_TRIPS, PASS_VALID_MONTHS, PLANS, SUB_TRIPS_PER_MONTH,
  formatPrice, type PlanId, type PlanName,
} from "@/lib/plans";
import { toast } from "sonner";

const FREE_FEATURES = [
  `${FREE_TRIPS} trip every 30 days`,
  `Up to ${FREE_MAX_DAYS} days per trip`,
  "Day-by-day itinerary with map",
  "Save, share and export to PDF",
];

const PAID_CARDS: { id: PlanId; period: string; features: string[]; renewal: string | null }[] = [
  {
    id:     "trip_pass",
    period: "one-off",
    features: [
      `${PASS_TRIPS} trips`,
      `Up to ${PAID_MAX_DAYS} days per trip`,
      `Use them within ${PASS_VALID_MONTHS} months`,
      "Passes add up",
    ],
    renewal: null,
  },
  {
    id:     "monthly",
    period: "per month",
    features: [
      `${SUB_TRIPS_PER_MONTH} trips every month`,
      `Up to ${PAID_MAX_DAYS} days per trip`,
      "Unused trips do not roll over",
      "Cancel at any time",
    ],
    renewal: `Renews automatically at ${formatPrice(PLANS.monthly.amount)} every month until cancelled.`,
  },
  {
    id:     "annual",
    period: "per year",
    features: [
      `${SUB_TRIPS_PER_MONTH} trips every month, refreshed monthly`,
      `Up to ${PAID_MAX_DAYS} days per trip`,
      "Unused trips do not roll over",
      "Cancel at any time",
    ],
    renewal: `Renews automatically at ${formatPrice(PLANS.annual.amount)} every year until cancelled.`,
  },
];

const FAQ = [
  {
    q: "What counts as one trip?",
    a: "Each itinerary we create for you uses one trip. Viewing, saving or sharing it uses none, and if something fails on our side you are not charged.",
  },
  {
    q: "When do my trips refresh?",
    a: `The free trip returns 30 days after you use it. Monthly and annual plans give ${SUB_TRIPS_PER_MONTH} trips each month, counted from the day you subscribed; an annual plan does not give the whole year at once. Unused trips do not roll over.`,
  },
  {
    q: "How does the Trip Pass work?",
    a: `A single payment for ${PASS_TRIPS} trips of up to ${PAID_MAX_DAYS} days, valid for ${PASS_VALID_MONTHS} months. It does not renew. Subscribers can buy one too: it is used once the month's trips are gone.`,
  },
  {
    q: "Is my payment information secure?",
    a: "Payments are handled entirely by our secure payment provider. TravalBee never stores your card details.",
  },
  {
    q: "Do you offer refunds?",
    a: "We offer refunds within 7 days of purchase if you are not satisfied. See our Refund Policy for details.",
  },
];

const CTA_CLASS =
  "flex items-center justify-center gap-2 w-full text-center micro-copy bg-burnt-orange text-white px-6 py-3.5 transition-all hover:bg-burnt-orange/90 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-burnt-orange";
const STATUS_CLASS = "flex items-center justify-center gap-2 w-full text-center micro-copy border border-ink/20 px-6 py-3.5 text-ink";

function CancelledBanner() {
  const searchParams = useSearchParams();
  if (searchParams.get("cancelled") !== "1") return null;
  return (
    <p className="micro-copy text-ink-light border border-ink/10 inline-block px-4 py-2 mb-8">
      Checkout cancelled &mdash; no charge was made.
    </p>
  );
}

export default function PricingPage() {
  const [loading, setLoading] = useState<PlanId | null>(null);
  const [subscription, setSubscription] = useState<PlanName | null>(null); // the plan already subscribed to
  const { isSignedIn } = useAuth();

  useEffect(() => {
    if (!isSignedIn) return;
    fetch("/api/user/profile")
      .then((r) => r.json())
      .then((data) => { if (data.isPremium) setSubscription(data.plan); })
      .catch(() => {});
  }, [isSignedIn]);

  async function handleBuy(plan: PlanId) {
    setLoading(plan);
    try {
      const res = await fetch("/api/stripe/checkout", {
        method:  "POST",
        headers: { "Content-Type": "application/json" },
        body:    JSON.stringify({ plan }),
      });
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      } else if (data.portalUrl) {
        // Already subscribed — manage the existing subscription instead of starting a second one.
        window.location.href = data.portalUrl;
      } else {
        toast.error("Checkout failed", { description: data.error ?? "Please try again." });
        setLoading(null);
      }
    } catch (err) {
      console.error("[pricing] Checkout error", err);
      toast.error("Checkout failed", { description: "Please try again." });
      setLoading(null);
    }
  }

  function action(plan: PlanId) {
    // A subscriber manages the subscription in the billing portal, but can still buy a pass.
    if (subscription && plan !== "trip_pass") {
      return (
        <a href="/api/stripe/portal" className={STATUS_CLASS}>
          {subscription === plan && <Check size={13} strokeWidth={2} />}
          {subscription === plan ? "Your plan · Manage" : "Manage"}
        </a>
      );
    }
    if (!CHECKOUT_UI_ENABLED) {
      return <button type="button" disabled className={CTA_CLASS}>Coming Soon</button>;
    }
    const label = plan === "trip_pass" ? "Buy Trip Pass" : `Subscribe ${PLANS[plan].name}`;
    if (!isSignedIn) {
      return (
        <SignInButton mode="modal">
          <button className={CTA_CLASS}>Sign in to buy</button>
        </SignInButton>
      );
    }
    return (
      <button onClick={() => handleBuy(plan)} disabled={loading !== null} className={CTA_CLASS}>
        {loading === plan ? (
          <>
            <Loader2 size={13} className="animate-spin" />
            Redirecting&hellip;
          </>
        ) : (
          label
        )}
      </button>
    );
  }

  return (
    <main className="min-h-screen bg-paper">
      <Navbar />

      <section className="pt-32 pb-24 px-6 md:px-16 max-w-screen-xl mx-auto">

        <BackButton href="/" label="HOME" />

        {/* Header */}
        <motion.div
          initial={{ opacity: 0, y: 24 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, ease: "easeOut" }}
          className="text-center mb-16"
        >
          <Suspense fallback={null}>
            <CancelledBanner />
          </Suspense>
          <p className="micro-copy text-ink-light mb-4">Simple Pricing</p>
          <h1 className="font-serif italic text-5xl md:text-8xl text-ink leading-none">
            A plan for<br />every journey.
          </h1>
        </motion.div>

        {/* Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-px bg-ink/5">

          {/* Free Card */}
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, ease: "easeOut", delay: 0.1 }}
            className="bg-paper p-8 flex flex-col"
          >
            <p className="micro-copy text-ink-light mb-6">Free</p>
            <div className="mb-8">
              <span className="font-serif italic text-5xl text-ink">$0</span>
              <span className="micro-copy text-ink-light ml-2">forever</span>
            </div>
            <ul className="space-y-3 mb-10 flex-1">
              {FREE_FEATURES.map((f) => (
                <li key={f} className="flex items-start gap-3">
                  <Check size={13} className="text-ink-light shrink-0 mt-0.5" strokeWidth={2} />
                  <span className="font-sans text-sm text-ink-light">{f}</span>
                </li>
              ))}
            </ul>
            <Link
              href="/curate"
              className="block text-center micro-copy border border-ink/20 px-6 py-3.5 hover:bg-ink hover:text-paper transition-all"
            >
              Get Started Free
            </Link>
          </motion.div>

          {/* Paid Cards */}
          {PAID_CARDS.map((card, i) => (
            <motion.div
              key={card.id}
              initial={{ opacity: 0, y: 24 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.5, ease: "easeOut", delay: 0.2 + i * 0.1 }}
              className="bg-paper-dark p-8 flex flex-col"
            >
              <p className="micro-copy text-ink-light mb-6">{PLANS[card.id].name}</p>
              <div className="mb-8">
                <span className="font-serif italic text-5xl text-ink">{formatPrice(PLANS[card.id].amount)}</span>
                <span className="micro-copy text-ink-light ml-2">{card.period}</span>
              </div>
              <ul className="space-y-3 mb-10 flex-1">
                {card.features.map((f) => (
                  <li key={f} className="flex items-start gap-3">
                    <Check size={13} className="text-burnt-orange shrink-0 mt-0.5" strokeWidth={2} />
                    <span className="font-sans text-sm text-ink">{f}</span>
                  </li>
                ))}
              </ul>
              {action(card.id)}
              <p className="font-sans text-xs text-ink-light leading-relaxed mt-3 min-h-[3rem]">
                {card.renewal ?? "A single payment. Nothing renews."}
              </p>
            </motion.div>
          ))}

        </div>

        {/* FAQ strip */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.6, delay: 0.4 }}
          className="mt-20 max-w-2xl mx-auto"
        >
          <p className="micro-copy text-ink-light text-center mb-10">Common Questions</p>
          {FAQ.map((item, i) => (
            <motion.div
              key={item.q}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, delay: 0.5 + i * 0.08 }}
              className="border-b border-ink/5 py-6"
            >
              <p className="font-serif italic text-xl text-ink mb-2">{item.q}</p>
              <p className="font-sans text-sm text-ink-light leading-relaxed">{item.a}</p>
            </motion.div>
          ))}
        </motion.div>

      </section>

      {/* Footer */}
      <SiteFooter />
    </main>
  );
}
