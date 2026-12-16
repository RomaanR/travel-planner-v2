// Sign-up details between the sign-up step and the saved profile. Held in memory only (never in browser
// storage, a URL or a log): a reload drops them, and /welcome then asks again. Nothing is stored on the
// server before the email address is verified and the user is signed in.
import { authFetch } from "../auth/authFlow.ts";
import type { AuthResult } from "../auth/authFlow.ts";
import type { ProfileDraft } from "./profileForm.ts";
import { markProfileComplete } from "./gateRules.ts";

export type SignupDraft = { email: string; values: ProfileDraft };

const SAVE_TIMEOUT_MS = 10_000;

const sameEmail = (a: string, b: unknown): boolean => typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

let kept: SignupDraft | null = null;

export function clearSignupDraft(): void {
  kept = null;
}

/** The details that could not be saved, for the same account only. Another account discards them. */
export function peekSignupDraft(email: string): SignupDraft | null {
  if (kept && !sameEmail(kept.email, email)) kept = null;
  return kept;
}

export type SaveProfile = (values: ProfileDraft) => Promise<Pick<AuthResult, "ok">>;

const postProfile: SaveProfile = (values) =>
  Promise.race([
    authFetch("/api/account/profile", values),
    new Promise<{ ok: false }>((resolve) => setTimeout(() => resolve({ ok: false }), SAVE_TIMEOUT_MS)),
  ]);

/**
 * Called after sign-in and before the app hears of it. Saves only when this dialog verified the address
 * (`confirmedEmail`) and the account signed in is that address. A failure keeps the details for /welcome and
 * never stops the sign-in.
 */
export async function saveSignupDetails(
  draft: SignupDraft | null,
  confirmedEmail: string | null,
  user: unknown,
  save: SaveProfile = postProfile,
): Promise<"skipped" | "saved" | "failed"> {
  const { userId, email } = (user ?? {}) as { userId?: unknown; email?: unknown };
  if (!draft || !confirmedEmail || !sameEmail(draft.email, confirmedEmail) || !sameEmail(draft.email, email)) return "skipped";
  if (!(await save(draft.values)).ok) {
    kept = draft;
    return "failed";
  }
  kept = null;
  if (typeof userId === "string") markProfileComplete(userId);
  return "saved";
}
