import type { Metadata } from "next";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { FREE_MONTHLY_GENERATIONS, PREMIUM_MONTHLY_CREDITS, getCreditStatus } from "@/lib/credits";
import Navbar from "@/components/Navbar";
import UnauthenticatedState from "@/components/UnauthenticatedState";
import AccountView from "@/components/account/AccountView";

export const dynamic = "force-dynamic";

// Private page: keep it out of search results.
export const metadata: Metadata = {
  title: "Account",
  robots: { index: false, follow: false },
};

export default async function AccountPage() {
  const user = await getCurrentUser();

  if (!user) {
    return (
      <div className="min-h-screen bg-paper">
        <Navbar />
        <UnauthenticatedState />
      </div>
    );
  }

  // Read-only, same sources as /dashboard and /trips (balance rules live in src/lib/credits.ts).
  const [credit, journeyCount] = await Promise.all([
    getCreditStatus(user.userId, user.email),
    prisma.trip.count({ where: { userId: user.userId } }),
  ]);

  return (
    <div className="min-h-screen bg-paper">
      <Navbar />
      <main>
        <AccountView
          userId={user.userId}
          email={user.email}
          provider={user.provider}
          isPremium={credit.isPremium}
          remaining={credit.remaining}
          perPeriod={credit.isPremium ? PREMIUM_MONTHLY_CREDITS : FREE_MONTHLY_GENERATIONS}
          maxDays={credit.maxDays}
          journeyCount={journeyCount}
        />
      </main>
    </div>
  );
}
