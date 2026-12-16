// Free-tier trip counting, kept free of "@/" imports so scripts/ tests can load it directly.
//
// A free trip is charged by its CostLog row (userId, success=true, last 30 days, chargedTo "free" or
// null). When an account is deleted its rows are re-keyed to a tombstone ("tomb:" + keyed hash of the
// normalised email) instead of being detached, so deleting and re-registering the same address does not
// hand out fresh trips.
import type { Prisma, PrismaClient } from "@prisma/client";
import { tombstoneKeyFromEnv } from "./auth/emailKey.ts";
import { isProduction } from "./auth/config.ts";
import { authError, authWarn } from "./auth/log.ts";
import type { AuthLogger } from "./auth/log.ts";
import { FREE_TRIPS } from "./plans.ts";

export const FREE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

export type Db = Prisma.TransactionClient | PrismaClient;

/** The rows that used up a free trip. Pass and subscription trips carry their own chargedTo. */
function freeCharges(userId: string, tombstoneKey: string | null | undefined, now: Date) {
  return {
    userId:    tombstoneKey ? { in: [userId, tombstoneKey] } : userId,
    createdAt: { gte: new Date(now.getTime() - FREE_WINDOW_MS) },
    success:   true,
    OR:        [{ chargedTo: null }, { chargedTo: "free" }],
  };
}

/**
 * Free trips left in the rolling 30-day window. `tombstoneKey` (see tombstoneKeyForEmail)
 * adds the rows an earlier, deleted account with the same email left behind.
 */
export async function freeCreditsRemaining(db: Db, userId: string, bonusCredits: number, tombstoneKey?: string | null, now = new Date()): Promise<number> {
  const used = await db.costLog.count({ where: freeCharges(userId, tombstoneKey, now) });
  return Math.max(0, FREE_TRIPS + bonusCredits - used);
}

/** When the next free trip becomes available, or null when one is available now (or never will be). */
export async function freeRefreshesAt(db: Db, userId: string, bonusCredits: number, tombstoneKey?: string | null, now = new Date()): Promise<Date | null> {
  const allowance = FREE_TRIPS + bonusCredits;
  const where = freeCharges(userId, tombstoneKey, now);
  const used = await db.costLog.count({ where });
  if (allowance <= 0 || used < allowance) return null;
  // Oldest first: once this row leaves the window, one trip is free again.
  const row = await db.costLog.findFirst({ where, orderBy: { createdAt: "asc" }, skip: used - allowance, select: { createdAt: true } });
  return row ? new Date(row.createdAt.getTime() + FREE_WINDOW_MS) : null;
}

let warned = false;

/**
 * The tombstone key for an email, or null when there is no email or EMAIL_HASH_PEPPER is missing. Never
 * throws: a missing pepper only weakens the re-signup check, it must not break a request. Logged once.
 */
export async function tombstoneKeyForEmail(
  email: string | null | undefined,
  opts: { env?: Record<string, string | undefined>; log?: AuthLogger; errorLog?: AuthLogger } = {},
): Promise<string | null> {
  if (!email?.trim()) return null;
  try {
    return await tombstoneKeyFromEnv(email, opts.env);
  } catch {
    if (!warned) {
      warned = true;
      (opts.log ?? authWarn)("credits_tombstone_unavailable", { cause: "EMAIL_HASH_PEPPER" });
    }
    // In production this is a deployment mistake that silently weakens the free-credit rule: say so loudly (throttled).
    if (isProduction(opts.env ?? process.env)) (opts.errorLog ?? authError)("auth_pepper_missing", { cause: "credits" });
    return null;
  }
}

/** Test seam: allow the once-only warning to fire again. */
export function resetTombstoneWarning(): void {
  warned = false;
}
