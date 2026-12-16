import { prisma } from "@/lib/db";
import { tombstoneKeyForEmail } from "@/lib/freeCredits";
import * as entitlements from "@/lib/entitlements";

// ─── Credits ──────────────────────────────────────────────────────────────────
// One rule set for every generation entry point and every page that shows a balance. The rules live in
// src/lib/plans.ts and src/lib/entitlements.ts; this binds them to the app's database.
//
// Only successful generations are charged, once per requestId: a trip is reserved before generating,
// then committed on success or released. Leaving the page doesn't cancel a generation — the server
// finishes it and the page resumes it (src/lib/generationStore.ts) — so a retry or reload never charges
// twice. Failures on our side are never charged.

export type CreditStatus = entitlements.Entitlements;

/** Current balances for a signed-in user. Read-only — safe to call from any page. */
export async function getCreditStatus(userId: string, email?: string | null): Promise<CreditStatus> {
  return entitlements.getEntitlements(prisma, userId, { tombstoneKey: await tombstoneKeyForEmail(email) });
}

export async function reserveTrip(userId: string, email: string | null | undefined, requestId: string, days: number) {
  return entitlements.reserveTrip(prisma, { userId, requestId, days, tombstoneKey: await tombstoneKeyForEmail(email) });
}

export const commitTrip = (userId: string, requestId: string) => entitlements.commitTrip(prisma, userId, requestId);

export const releaseTrip = (userId: string, requestId: string) => entitlements.releaseTrip(prisma, userId, requestId);

/** Counts a successful generation on the profile (dashboard statistic only). */
export async function recordGeneration(userId: string): Promise<void> {
  await prisma.userProfile.upsert({
    where:  { id: userId },
    create: { id: userId, totalGenerations: 1 },
    update: { totalGenerations: { increment: 1 } },
  });
}
