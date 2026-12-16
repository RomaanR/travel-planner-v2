import type { Metadata } from "next";
import { getCurrentUser } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { getCreditStatus } from "@/lib/credits";
import { errorCause } from "@/lib/auth/handlers/common";
import { authWarn } from "@/lib/auth/log";
import { hasPassword } from "@/lib/account/passwordHandler";
import { publicProfile } from "@/lib/account/profileHandlers";
import Navbar from "@/components/Navbar";
import UnauthenticatedState from "@/components/UnauthenticatedState";
import AccountView, { type AccountDetails } from "@/components/account/AccountView";

export const dynamic = "force-dynamic";

// Private page: keep it out of search results.
export const metadata: Metadata = {
  title: "Account",
  robots: { index: false, follow: false },
};

/** Its own try/catch: the rest of the page (deletion above all) must work when this cannot be read. */
async function readDetails(userId: string): Promise<AccountDetails> {
  try {
    const row = await prisma.accountProfile.findUnique({ where: { userId } });
    return { available: true, profile: row ? publicProfile(row) : null };
  } catch (err) {
    authWarn("account_profile_read_failed", errorCause(err));
    return { available: false };
  }
}

export default async function AccountPage() {
  // Personal details are shown here, so a session ended elsewhere is refused.
  const user = await getCurrentUser({ checkRevoked: true });

  if (!user) {
    return (
      <div className="min-h-screen bg-paper">
        <Navbar />
        <UnauthenticatedState />
      </div>
    );
  }

  // Read-only, same sources as /dashboard and /trips (balance rules live in src/lib/credits.ts).
  const [credit, journeyCount, details] = await Promise.all([
    getCreditStatus(user.userId, user.email),
    prisma.trip.count({ where: { userId: user.userId } }),
    readDetails(user.userId),
  ]);

  return (
    <div className="min-h-screen bg-paper">
      <Navbar />
      <main>
        <AccountView
          userId={user.userId}
          email={user.email}
          provider={user.provider}
          balances={credit}
          journeyCount={journeyCount}
          details={details}
          hasPassword={hasPassword(user.cognitoUsername)}
        />
      </main>
    </div>
  );
}
