import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, isAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import RevenueView from "@/components/admin/RevenueView";
import { parsePeriod, periodStart } from "@/lib/admin/model";
import { loadBilling, loadRevenue } from "@/lib/admin/queries";
import { adminSections } from "@/lib/admin/sections";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AdminRevenuePage({ searchParams }: { searchParams: { period?: string | string[] } }) {
  const { userId } = await auth({ checkRevoked: true });
  if (!isAdmin(userId)) notFound();

  const period = parsePeriod(searchParams.period);
  const since = periodStart(period, new Date());
  const section = adminSections();

  const [revenue, billing] = await Promise.all([
    section("revenue", () => loadRevenue(prisma, since)),
    section("billing", () => loadBilling(prisma)),
  ]);

  return <RevenueView period={period} revenue={revenue} billing={billing} />;
}
