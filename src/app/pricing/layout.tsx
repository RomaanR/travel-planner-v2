import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Pricing",
  description:
    "Plans for TravalBee, the luxury itinerary planner. Start free with one trip every 30 days; a Trip Pass, Monthly or Annual plan adds longer trips of up to 7 days.",
  alternates: { canonical: "/pricing" },
};

export default function PricingLayout({ children }: { children: React.ReactNode }) {
  return children;
}
