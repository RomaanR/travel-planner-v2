import { prisma } from "@/lib/db";
import { stripe } from "@/lib/stripe";
import { BLOCKING_SUBSCRIPTION_STATUSES } from "@/lib/billing";
import { tombstoneKeyForEmail } from "@/lib/freeCredits";
import { deleteUserDataWith } from "@/lib/accountDeletionCore";
import { isProduction } from "@/lib/auth/config";
import { authError } from "@/lib/auth/log";

/**
 * Removes a deleted user's personal data. Idempotent — safe to retry. `email` (from the ID token) is
 * used only to re-key the cost logs to a hashed tombstone; see accountDeletionCore.ts for the rules.
 */
export async function deleteUserData(userId: string, email?: string | null): Promise<void> {
  await deleteUserDataWith(
    {
      prisma: {
        userProfile: prisma.userProfile,
        deleteInTransaction: async (id, costLogOwner) => {
          await prisma.$transaction([
            prisma.trip.deleteMany({ where: { userId: id } }),
            prisma.costLog.updateMany({ where: { userId: id }, data: { userId: costLogOwner } }),
            prisma.userProfile.deleteMany({ where: { id } }),
          ]);
        },
      },
      deleteAccountProfile: (id) => prisma.accountProfile.deleteMany({ where: { userId: id } }),
      stripeConfigured: () => !!process.env.STRIPE_SECRET_KEY,
      stripe,
      blockingStatuses: BLOCKING_SUBSCRIPTION_STATUSES,
      tombstoneKey: (e) => tombstoneKeyForEmail(e),
      strict: () => isProduction(process.env),
      log: authError,
    },
    userId,
    email,
  );
}
