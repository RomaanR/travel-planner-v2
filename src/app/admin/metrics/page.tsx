import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, isAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import OverviewView from "@/components/admin/OverviewView";
import { parsePeriod, periodStart } from "@/lib/admin/model";
import {
  loadActiveUsers, loadAudience, loadDailyGenerations, loadDailySignups, loadFunnel, loadGenerationStats,
  loadSavedTrips, loadTopDestinations, loadUserTotals,
} from "@/lib/admin/queries";
import { adminSections } from "@/lib/admin/sections";

export const dynamic = "force-dynamic";

// No title: it would also reach the 404 that non-admins get.
export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AdminOverviewPage({ searchParams }: { searchParams: { period?: string | string[] } }) {
  const { userId } = await auth({ checkRevoked: true });
  if (!isAdmin(userId)) notFound();

  const period = parsePeriod(searchParams.period);
  const now = new Date();
  const since = periodStart(period, now);
  const section = adminSections();

  const [users, active, generations, savedTrips, dailyGenerations, dailySignups, funnel, audience, destinations] = await Promise.all([
    section("users", () => loadUserTotals(prisma, since)),
    section("active_users", () => loadActiveUsers(prisma, now)),
    section("generations", () => loadGenerationStats(prisma, since)),
    section("saved_trips", () => loadSavedTrips(prisma, since)),
    section("daily_generations", () => loadDailyGenerations(prisma, now)),
    section("daily_signups", () => loadDailySignups(prisma, now)),
    section("funnel", () => loadFunnel(prisma, since)),
    section("audience", () => loadAudience(prisma, since)),
    section("destinations", () => loadTopDestinations(prisma, since)),
  ]);

  return (
    <OverviewView
      period={period}
      users={users}
      active={active}
      generations={generations}
      savedTrips={savedTrips}
      dailyGenerations={dailyGenerations}
      dailySignups={dailySignups}
      funnel={funnel}
      audience={audience}
      destinations={destinations}
    />
  );
}
