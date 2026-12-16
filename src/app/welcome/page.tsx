import type { Metadata } from "next";
import { redirect } from "next/navigation";
import Navbar from "@/components/Navbar";
import UnauthenticatedState from "@/components/UnauthenticatedState";
import WelcomeForm from "@/components/account/WelcomeForm";
import { welcomeReturnTo } from "@/components/account/gateRules";
import { namePrefill } from "@/lib/account/profileRules";
import { getCurrentUser } from "@/lib/auth";
import { errorCause } from "@/lib/auth/handlers/common";
import { authWarn } from "@/lib/auth/log";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Complete your profile",
  robots: { index: false, follow: false },
};

export default async function WelcomePage({ searchParams }: { searchParams: { returnTo?: string | string[] } }) {
  const returnTo = welcomeReturnTo(typeof searchParams.returnTo === "string" ? searchParams.returnTo : null);
  const user = await getCurrentUser({ checkRevoked: true });

  if (!user) {
    return (
      <div className="min-h-screen bg-paper">
        <Navbar />
        <UnauthenticatedState />
      </div>
    );
  }

  // Nothing to ask when the profile exists, and no way to save one when the table cannot be read.
  let ask = false;
  try {
    ask = (await prisma.accountProfile.findUnique({ where: { userId: user.userId }, select: { userId: true } })) === null;
  } catch (err) {
    authWarn("account_profile_read_failed", errorCause(err));
  }
  if (!ask) redirect(returnTo);

  return (
    <div className="min-h-screen bg-paper">
      <Navbar />
      <main>
        <WelcomeForm userId={user.userId} email={user.email} returnTo={returnTo} prefill={namePrefill(user.name)} />
      </main>
    </div>
  );
}
