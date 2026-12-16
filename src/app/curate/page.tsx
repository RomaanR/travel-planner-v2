export const dynamic = "force-dynamic";

import type { Metadata } from "next";
import { getCurrentUser } from "@/lib/auth";
import { getCreditStatus } from "@/lib/credits";
import CurateClient from "./CurateClient";

export const metadata: Metadata = {
  title: "Plan your trip",
  description:
    "Tell TravalBee your destination, dates and preferences and get a curated day-by-day itinerary in about a minute, with real places, opening hours and a map.",
  alternates: { canonical: "/curate" },
};

export default async function CuratePage() {
  const user = await getCurrentUser();

  // Anonymous visitors skip the credits system entirely — their generation
  // quota is enforced server-side by IP in /api/itinerary-stream instead.
  if (!user) {
    return <CurateClient credits={undefined} />;
  }

  // Same rules the generation route enforces (src/lib/credits.ts).
  const { remaining, paymentPending } = await getCreditStatus(user.userId, user.email);
  return <CurateClient credits={remaining} paymentPending={paymentPending} />;
}
