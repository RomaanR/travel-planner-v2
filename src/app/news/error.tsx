"use client";

import { useRouter } from "next/navigation";
import { startTransition } from "react";
import Navbar from "@/components/Navbar";
import SiteFooter from "@/components/SiteFooter";

// Shown when a /news page cannot load its data (the page throws instead of rendering "no alerts").
// The server answers 500 with an almost empty HTML shell; this boundary renders after hydration, so a
// visitor without JavaScript (or a crawler that does not run it) sees a blank page during an outage.
const OFFICIAL = [
  { label: "UK FCDO travel advice", href: "https://www.gov.uk/foreign-travel-advice" },
  { label: "US State Department advisories", href: "https://travel.state.gov/content/travel/en/traveladvisories/traveladvisories.html/" },
  { label: "GDACS disaster alerts", href: "https://www.gdacs.org/" },
];

export default function NewsError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const router = useRouter();
  // reset() alone only re-renders the boundary with the same failed server render; refresh() asks the server again.
  const retry = () => startTransition(() => {
    router.refresh();
    reset();
  });

  return (
    <main className="min-h-screen bg-paper">
      <Navbar />
      <section className="pt-32 pb-24 px-6 md:px-16 max-w-screen-xl mx-auto">
        <p className="micro-copy text-xs text-ink-light mb-4">Travel News</p>
        <div role="alert" className="border border-ink/15 bg-white p-8">
          <p className="font-serif italic text-2xl text-ink mb-2">We couldn&apos;t load the latest alerts.</p>
          <p className="font-sans text-base text-ink/85 mb-4 max-w-xl">
            Please try again in a moment. In the meantime, check the official sources directly before you travel:
          </p>
          <ul className="font-sans text-base space-y-1 mb-6">
            {OFFICIAL.map((o) => (
              <li key={o.href}>
                <a href={o.href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2 hover:text-burnt-orange">{o.label}</a>
              </li>
            ))}
          </ul>
          <button type="button" onClick={retry} className="micro-copy text-xs underline underline-offset-4 min-h-[44px] hover:text-burnt-orange">
            Try again
          </button>
        </div>
      </section>
      <SiteFooter />
    </main>
  );
}
