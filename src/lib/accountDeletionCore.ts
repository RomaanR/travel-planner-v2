// Account-data deletion with injected dependencies (no "@/" imports) so scripts/ tests can drive it.
// accountDeletion.ts wires the real Prisma client and Stripe.
//
// - Cancels any live Stripe subscription, so a deleted account is never billed again. Dormant while
//   Stripe is not configured (no STRIPE_SECRET_KEY): nothing is called then.
// - Deletes saved trips, the user profile and the account details (name, username, phone, consents).
// - Re-keys cost logs to the email tombstone (anonymous for unit-economics reporting, but still counted
//   by the free-credit rule); without an email they are detached (userId = null). Without a pepper they
//   are detached only outside production: in production the deletion is refused (DeletionRefusedError).
// - Keeps Subscription / Invoice / Dispute / TripPass / TripCharge rows: financial and usage records we
//   retain. They hold only the opaque user id, which no longer resolves to a person, so unused pass trips
//   are forfeited.
//
// Idempotent: every step is a delete or an update by userId, so a retry after a partial failure (or a
// repeat call) finds nothing left to do.

import type { AuthLogger } from "./auth/log.ts";

/** Deletion was refused without touching anything; retry once the deployment is fixed. The handler answers 503 UNAVAILABLE. */
export class DeletionRefusedError extends Error {
  code = "UNAVAILABLE" as const;
  constructor(reason: string) {
    super(`Account deletion refused: ${reason}`);
    this.name = "DeletionRefusedError";
  }
}

export type DeletionDeps = {
  prisma: {
    userProfile: { findUnique(args: { where: { id: string }; select: { stripeCustomerId: true } }): Promise<{ stripeCustomerId: string | null } | null> };
    /** The deletes and the tombstone update run as one transaction, in this order. */
    deleteInTransaction(userId: string, costLogOwner: string | null): Promise<void>;
  };
  /** Removes the AccountProfile row. Kept out of the transaction, so a missing table cannot block deletion. */
  deleteAccountProfile(userId: string): Promise<unknown>;
  stripeConfigured(): boolean;
  stripe: {
    subscriptions: {
      list(args: { customer: string; status: "all"; limit: number }): Promise<{ data: { id: string; status: string }[] }>;
      cancel(id: string): Promise<unknown>;
    };
  };
  blockingStatuses: readonly string[];
  /** Tombstone key for the email, or null when it cannot be computed (no email or no pepper). */
  tombstoneKey(email: string | null | undefined): Promise<string | null>;
  /** Strict (production) mode: a user with an email must get a tombstone, or nothing is deleted. */
  strict(): boolean;
  /** Error-level, throttled logger. */
  log: AuthLogger;
};

export async function deleteUserDataWith(deps: DeletionDeps, userId: string, email?: string | null): Promise<void> {
  // Computed first: the email is not stored anywhere else once the account is gone.
  const costLogOwner = await deps.tombstoneKey(email);

  // Detaching the cost logs instead would let delete-and-re-register hand out fresh free credits. In
  // production that is a deployment mistake (EMAIL_HASH_PEPPER), so refuse and leave every row alone.
  if (email?.trim() && costLogOwner === null && deps.strict()) {
    deps.log("auth_pepper_missing", { cause: "account_delete" });
    throw new DeletionRefusedError("no tombstone key");
  }

  if (deps.stripeConfigured()) {
    const profile = await deps.prisma.userProfile.findUnique({ where: { id: userId }, select: { stripeCustomerId: true } });
    if (profile?.stripeCustomerId) {
      const subs = await deps.stripe.subscriptions.list({ customer: profile.stripeCustomerId, status: "all", limit: 20 });
      for (const sub of subs.data) {
        if (deps.blockingStatuses.includes(sub.status)) {
          await deps.stripe.subscriptions.cancel(sub.id);
        }
      }
    }
  }

  try {
    await deps.deleteAccountProfile(userId);
  } catch (err) {
    // P2021: the table has not been created yet, so there is nothing of theirs in it.
    if ((err as { code?: unknown } | null)?.code !== "P2021") throw err;
  }

  await deps.prisma.deleteInTransaction(userId, costLogOwner);
}
