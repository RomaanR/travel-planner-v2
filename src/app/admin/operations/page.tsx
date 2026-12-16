import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, isAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import OperationsView from "@/components/admin/OperationsView";
import { loadAdvisoryChanges, loadFeeds, loadNews, loadPlaceCache, loadSupport } from "@/lib/admin/queries";
import { adminSections } from "@/lib/admin/sections";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AdminOperationsPage() {
  const { userId } = await auth({ checkRevoked: true });
  if (!isAdmin(userId)) notFound();

  const section = adminSections();
  const [support, news, feeds, advisories, cache] = await Promise.all([
    section("support", () => loadSupport(prisma)),
    section("news", () => loadNews(prisma)),
    section("feeds", () => loadFeeds(prisma)),
    section("advisory_changes", () => loadAdvisoryChanges(prisma, new Date())),
    section("place_cache", () => loadPlaceCache(prisma)),
  ]);

  return <OperationsView support={support} news={news} feeds={feeds} advisories={advisories} cache={cache} />;
}
