import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { auth, isAdmin } from "@/lib/auth";
import { prisma } from "@/lib/db";
import UsersView from "@/components/admin/UsersView";
import { loadTripStats, loadUsersTable } from "@/lib/admin/queries";
import { adminSections } from "@/lib/admin/sections";
import type { EmailLookup } from "@/lib/admin/userEmails";
import { lookupUserEmails } from "@/lib/admin/userEmailsServer";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function AdminUsersPage() {
  const { userId } = await auth({ checkRevoked: true });
  if (!isAdmin(userId)) notFound();

  const section = adminSections();
  const [trips, users] = await Promise.all([
    section("trips", () => loadTripStats(prisma, new Date())),
    section("users_table", () => loadUsersTable(prisma, new Date())),
  ]);

  // Emails are read live from Cognito for the rows shown; a failure only changes a cell, never the page.
  const emails = users.ok ? await lookupUserEmails(users.data.map((u) => u.id)).catch(() => new Map<string, EmailLookup>()) : new Map<string, EmailLookup>();

  return <UsersView trips={trips} users={users} emails={emails} />;
}
