// Pure logic behind the profile forms (sign-up, /welcome, /account): the draft held in memory, which field
// to focus, and what the server's answers mean. No React, so scripts/test-account-profile.mjs loads it.
import { authFetch } from "../auth/authFlow.ts";
import type { AuthFailure, FetchLike } from "../auth/authFlow.ts";
import { FIELD_MESSAGES, validateProfile } from "../../lib/account/profileRules.ts";
import type { FieldErrors, FieldName, ProfileValues } from "../../lib/account/profileRules.ts";

/** What the form holds: every text field as typed. The server accepts it as it is. */
export type ProfileDraft = {
  firstName: string;
  lastName: string;
  username: string;
  phone: string;
  country: string;
  marketingOptIn: boolean;
  acceptTerms: boolean;
};

export const emptyDraft = (over: Partial<ProfileDraft> = {}): ProfileDraft => ({
  firstName: "", lastName: "", username: "", phone: "", country: "", marketingOptIn: false, acceptTerms: false, ...over,
});

export const draftFromProfile = (profile: ProfileValues): ProfileDraft =>
  emptyDraft({ ...profile, phone: profile.phone ?? "", country: profile.country ?? "" });

export const draftErrors = (draft: ProfileDraft, create: boolean): FieldErrors => validateProfile(draft, { create }).errors;

/** Screen order, for moving focus to the first problem. */
export const PROFILE_FIELD_ORDER: readonly FieldName[] = ["firstName", "lastName", "username", "phone", "country", "marketingOptIn", "acceptTerms"];

export const firstInvalid = (errors: Partial<Record<string, string>>, order: readonly string[]): string | null =>
  order.find((name) => errors[name]) ?? null;

const KNOWN_MESSAGES = new Set<unknown>(Object.values(FIELD_MESSAGES));

/** The server's field messages, keeping only sentences of our own. */
export function serverFieldErrors(failure: AuthFailure): Partial<Record<string, string>> {
  if (failure.code === "USERNAME_TAKEN") return { username: FIELD_MESSAGES.usernameTaken };
  return Object.fromEntries(Object.entries(failure.fields ?? {}).filter(([, message]) => KNOWN_MESSAGES.has(message))) as Record<string, string>;
}

/** What to tell the user after the password route answered ok. */
export function passwordNotice(result: Record<string, unknown>): { title: string; description: string; warning: boolean } {
  const others = result.otherSessionsEnded === false;
  if (result.signedOut !== true) {
    return {
      title: "Password Updated",
      description: others ? "Other devices could not be signed out. Use Sign out of all devices below." : "Your other devices have been signed out.",
      warning: others,
    };
  }
  const uncertain = result.uncertain === true;
  const lead = uncertain
    ? "We could not confirm the change. Sign in with your new password; if that fails, use your previous one."
    : "Please sign in again with your new password.";
  return {
    title: uncertain ? "Please Sign In Again" : "Password Updated",
    description: others ? `${lead} Other devices could not be signed out. After signing in, use Sign out of all devices.` : lead,
    warning: uncertain || others,
  };
}

/** A message when the name cannot be used, null when it is free, undefined when it could not be checked. */
export async function usernameProblem(username: string, fetchImpl?: FetchLike): Promise<string | null | undefined> {
  const result = await authFetch("/api/account/username-availability", { username }, fetchImpl);
  if (!result.ok) return undefined;
  if (result.available === true) return null;
  if (result.reason === "taken") return FIELD_MESSAGES.usernameTaken;
  return result.reason === "format" ? FIELD_MESSAGES.usernameFormat : FIELD_MESSAGES.usernameNotAllowed;
}
