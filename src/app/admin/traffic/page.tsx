import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, isAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import TrafficView from "@/components/admin/TrafficView";
import { adminSections } from "@/lib/admin/sections";
import { parseRange, rangeWindow } from "@/lib/admin/trafficModel";
import { loadBreakdowns, loadConversions, loadDailyTraffic, loadSources, loadTrafficTotals } from "@/lib/admin/trafficQueries";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AdminTrafficPage({ searchParams }: { searchParams: { range?: string | string[] } }) {
  const { userId } = await auth({ checkRevoked: true });
  if (!isAdmin(userId)) notFound();

  const range = parseRange(searchParams.range);
  const now = new Date();
  const win = rangeWindow(range, now);
  const section = adminSections();
  const [totals, daily, breakdowns, sources] = await Promise.all([
    section("traffic_totals", async () => ({ ...(await loadTrafficTotals(prisma, win, now)), ...(await loadConversions(prisma, win)) })),
    section("traffic_daily", () => loadDailyTraffic(prisma, win, now)),
    section("traffic_breakdowns", () => loadBreakdowns(prisma, win)),
    section("traffic_sources", () => loadSources(prisma, win)),
  ]);

  return <TrafficView range={range} win={win} totals={totals} daily={daily} breakdowns={breakdowns} sources={sources} />;
}
