import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, isAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import CostsView from "@/components/admin/CostsView";
import { parsePeriod, periodStart } from "@/lib/admin/model";
import {
  loadCostByModel, loadDailyGenerations, loadExpensiveGenerations, loadGenerationLog, loadGenerationStats,
} from "@/lib/admin/queries";
import { adminSections } from "@/lib/admin/sections";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AdminCostsPage({ searchParams }: { searchParams: { period?: string | string[] } }) {
  const { userId } = await auth({ checkRevoked: true });
  if (!isAdmin(userId)) notFound();

  const period = parsePeriod(searchParams.period);
  const now = new Date();
  const since = periodStart(period, now);
  const section = adminSections();

  const [generations, daily, models, expensive, log] = await Promise.all([
    section("generations", () => loadGenerationStats(prisma, since)),
    section("daily_cost", () => loadDailyGenerations(prisma, now)),
    section("cost_by_model", () => loadCostByModel(prisma, since)),
    section("expensive_generations", () => loadExpensiveGenerations(prisma, since)),
    section("generation_log", () => loadGenerationLog(prisma, since)),
  ]);

  return <CostsView period={period} generations={generations} daily={daily} models={models} expensive={expensive} log={log} />;
}
