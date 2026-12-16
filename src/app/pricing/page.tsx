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
import { CHECKOUT_ENABLED } from "@/lib/checkout";
import { toast } from "sonner";

const FREE_FEATURES = [
  "5 Itineraries per month",
  "Up to 3 days per trip",
  "Standard Transit Modes",
  "Basic PDF Export",
  "Standard Routing",
];

const PRO_FEATURES = [
  "10 Itineraries per month",
  "Up to 14 days per trip",
  "Dedicated Concierge for personalised travel enquiries",
  "Advanced Transit (Car/Regional)",
];

const CTA_CLASS =
  "flex items-center justify-center gap-2 w-full text-center micro-copy bg-burnt-orange text-white px-6 py-3.5 transition-all hover:bg-burnt-orange/90 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-burnt-orange";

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
  const [loading, setLoading] = useState(false);
  const [isPremium, setIsPremium] = useState(false);
  const { isSignedIn } = useAuth();

  useEffect(() => {
    if (!isSignedIn) return;
    fetch("/api/user/profile")
      .then((r) => r.json())
      .then((data) => { if (data.isPremium) setIsPremium(true); })
      .catch(() => {});
  }, [isSignedIn]);

  async function handleUpgrade() {
    setLoading(true);
    try {
      const res = await fetch("/api/stripe/checkout", { method: "POST" });
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      } else if (data.portalUrl) {
        // Already subscribed — manage the existing subscription instead of starting a second one.
        window.location.href = data.portalUrl;
      } else {
        toast.error("Checkout failed", { description: data.error ?? "Please try again." });
        setLoading(false);
      }
    } catch (err) {
      console.error("[pricing] Checkout error", err);
      toast.error("Checkout failed", { description: "Please try again." });
      setLoading(false);
    }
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
            Pay once.<br />Travel forever.
          </h1>
        </motion.div>

        {/* Cards */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-px bg-ink/5 max-w-4xl mx-auto">

          {/* Free Card */}
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, ease: "easeOut", delay: 0.1 }}
            className="bg-paper p-8 md:p-12 flex flex-col"
          >
            <p className="micro-copy text-ink-light mb-6">Free</p>
            <div className="mb-8">
              <span className="font-serif italic text-6xl text-ink">$0</span>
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

          {/* Premium Card */}
          <motion.div
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.5, ease: "easeOut", delay: 0.2 }}
            className="bg-ink text-paper p-8 md:p-12 flex flex-col relative overflow-hidden"
          >
            <p className="micro-copy text-paper/50 mb-6">Premium</p>
            <div className="mb-8">
              <span className="font-serif italic text-5xl text-paper/30">&mdash;</span>
              <span className="micro-copy text-paper/40 ml-3">/ month</span>
            </div>
            <ul className="space-y-3 mb-10 flex-1">
              {PRO_FEATURES.map((f) => (
                <li key={f} className="flex items-start gap-3">
                  <Check size={13} className="text-burnt-orange shrink-0 mt-0.5" strokeWidth={2} />
                  <span className="font-sans text-sm text-paper/80">{f}</span>
                </li>
              ))}
            </ul>

            {isPremium ? (
              <div className="flex items-center justify-center gap-2 w-full text-center micro-copy border border-paper/30 px-6 py-3.5 text-paper/60 cursor-default">
                <Check size={13} strokeWidth={2} />
                You&apos;re on Premium
              </div>
            ) : !CHECKOUT_ENABLED ? (
              <button type="button" disabled className={CTA_CLASS}>
                Coming Soon
              </button>
            ) : isSignedIn ? (
              <button onClick={handleUpgrade} disabled={loading} className={CTA_CLASS}>
                {loading ? (
                  <>
                    <Loader2 size={13} className="animate-spin" />
                    Redirecting&hellip;
                  </>
                ) : (
                  "Upgrade to Premium"
                )}
              </button>
            ) : (
              <SignInButton mode="modal">
                <button className={CTA_CLASS}>
                  Sign in to Upgrade
                </button>
              </SignInButton>
            )}
          </motion.div>

        </div>

        {/* FAQ strip */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ duration: 0.6, delay: 0.4 }}
          className="mt-20 max-w-2xl mx-auto"
        >
          <p className="micro-copy text-ink-light text-center mb-10">Common Questions</p>
          {[
            {
              q: "What counts as one free itinerary?",
              a: "Each generation of a unique trip (destination + dates + preferences) counts as one. Viewing or sharing an existing itinerary does not consume your free generation.",
            },
            {
              q: "When do my itinerary credits reset?",
              a: "Your credits reset on your monthly billing date. Free users receive 5 itineraries per rolling 30-day window. Premium subscribers receive 10 itineraries per billing cycle, renewed automatically each month.",
            },
            {
              q: "Is my payment information secure?",
              a: "Payments are handled entirely by our secure payment provider. TravalBee never stores your card details.",
            },
            {
              q: "Do you offer refunds?",
              a: "We offer refunds within 7 days of purchase if you are not satisfied. See our Refund Policy for details.",
            },
          ].map((item, i) => (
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
