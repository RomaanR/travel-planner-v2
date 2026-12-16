// /api/account/profile (GET, POST, PUT) and POST /api/account/username-availability, with every dependency
// injected (relative imports only, so scripts/test-account-profile.mjs can drive them). The route files wire
// the real ones.
//
// The user id only ever comes from the verified session, and the email is read-only. Responses carry fixed
// messages that never echo the request. Log lines are an event name and an error class: no names, usernames,
// numbers or database messages.
import { z } from "zod";
import { authFailure, authJson, authOk, errorCause, limitFailure, parsePost, RETRY_AFTER_LONG_S, RETRY_AFTER_SHORT_S } from "../auth/handlers/common.ts";
import type { BaseDeps, Limiter } from "../auth/handlers/common.ts";
import type { SessionUser } from "../auth.ts";
import { MARKETING_CONSENT_VERSION, PRIVACY_VERSION, TERMS_VERSION } from "../legal.ts";
import { FIELD_MESSAGES, namePrefill, validateProfile } from "./profileRules.ts";
import type { FieldErrors, ProfileValues } from "./profileRules.ts";
import { checkUsername, usernameKey } from "./usernamePolicy.ts";

export type StoredProfile = ProfileValues & {
  userId: string;
  usernameKey: string;
  termsVersion: string;
  privacyVersion: string;
  termsAcceptedAt: Date;
  marketingConsentAt: Date | null;
  marketingConsentVersion: string | null;
};

/** The part of prisma.accountProfile used here. */
export type ProfileStore = {
  findUnique(args: { where: { userId: string } | { usernameKey: string } }): Promise<StoredProfile | null>;
  create(args: { data: StoredProfile }): Promise<StoredProfile>;
  update(args: { where: { userId: string }; data: Partial<StoredProfile> }): Promise<StoredProfile>;
};

export type ProfileDeps = BaseDeps & {
  /** The signed-in user, verified including the revocation check. */
  getUser(): Promise<SessionUser | null>;
  profiles: ProfileStore;
  /** Creating and updating, per user id. Fails closed. */
  limitProfileWrite: Limiter;
  /** Clock in ms. */
  now?: () => number;
};

export type AvailabilityDeps = BaseDeps & {
  clientIp: (headers: Headers) => string | null;
  /** Per IP. Fails closed. */
  limitUsernameCheck: Limiter;
  profiles: Pick<ProfileStore, "findUnique">;
};

// The values are checked field by field (profileRules.ts), so that each problem can be named.
const Body = z.record(z.string(), z.unknown());

const dbCode = (err: unknown): unknown => (err as { code?: unknown } | null)?.code;

export const publicProfile = (row: ProfileValues): ProfileValues => ({
  firstName: row.firstName,
  lastName: row.lastName,
  username: row.username,
  phone: row.phone,
  country: row.country,
  marketingOptIn: row.marketingOptIn,
});

const saved = (row: ProfileValues) => authOk({ complete: true, profile: publicProfile(row) });

const invalid = (fields: FieldErrors) =>
  authJson({ ok: false, code: "VALIDATION", message: "Please check the highlighted fields.", fields }, { status: 400 });

const noProfile = () => authJson({ ok: false, code: "BAD_REQUEST", message: "That request could not be completed." }, { status: 409 });

function unavailable(deps: BaseDeps, event: string, err: unknown): Response {
  deps.log(event, errorCause(err));
  return authFailure("UNAVAILABLE");
}

export async function handleUsernameAvailability(request: Request, deps: AvailabilityDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, z.object({ username: z.string().max(64) }));
  if (!parsed.ok) return parsed.response;

  // No shared "unknown" bucket: without a client IP the check is refused.
  const ip = deps.clientIp(request.headers);
  if (!ip) return authFailure("BAD_REQUEST");
  const blocked = limitFailure(await deps.limitUsernameCheck(ip), RETRY_AFTER_SHORT_S);
  if (blocked) return blocked;

  const username = parsed.data.username.trim();
  const refused = checkUsername(username);
  if (refused) return authOk({ available: false, reason: refused });
  try {
    const taken = await deps.profiles.findUnique({ where: { usernameKey: usernameKey(username) } });
    return authOk(taken ? { available: false, reason: "taken" } : { available: true });
  } catch (err) {
    return unavailable(deps, "account_username_check_failed", err);
  }
}

export async function handleGetProfile(deps: ProfileDeps): Promise<Response> {
  const user = await deps.getUser();
  if (!user) return authFailure("REAUTH_REQUIRED");
  try {
    const row = await deps.profiles.findUnique({ where: { userId: user.userId } });
    return authOk({
      complete: row !== null,
      profile: row ? publicProfile(row) : null,
      prefill: row ? null : namePrefill(user.name),
    });
  } catch (err) {
    return unavailable(deps, "account_profile_read_failed", err);
  }
}

type WriteStart = { response: Response } | { userId: string; body: Record<string, unknown>; existing: StoredProfile | null };

/** CSRF and parsing, session, limiter and the current row: the shared first half of POST and PUT. */
async function startWrite(request: Request, deps: ProfileDeps): Promise<WriteStart> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return { response: parsed.response };
  const user = await deps.getUser();
  if (!user) return { response: authFailure("REAUTH_REQUIRED") };
  const blocked = limitFailure(await deps.limitProfileWrite(user.userId), RETRY_AFTER_LONG_S);
  if (blocked) return { response: blocked };
  try {
    const existing = await deps.profiles.findUnique({ where: { userId: user.userId } });
    return { userId: user.userId, body: parsed.data, existing };
  } catch (err) {
    return { response: unavailable(deps, "account_profile_read_failed", err) };
  }
}

/** Create only: an existing profile is returned untouched. */
export async function handleCreateProfile(request: Request, deps: ProfileDeps): Promise<Response> {
  const start = await startWrite(request, deps);
  if ("response" in start) return start.response;
  const { userId, body, existing } = start;
  if (existing) return saved(existing);

  const { values, errors } = validateProfile(body, { create: true });
  if (!errors.username && checkUsername(values.username)) errors.username = FIELD_MESSAGES.usernameNotAllowed;
  if (Object.keys(errors).length > 0) return invalid(errors);

  const now = new Date((deps.now ?? Date.now)());
  try {
    const row = await deps.profiles.create({
      data: {
        ...values,
        userId,
        usernameKey: usernameKey(values.username),
        termsVersion: TERMS_VERSION,
        privacyVersion: PRIVACY_VERSION,
        termsAcceptedAt: now,
        marketingConsentAt: values.marketingOptIn ? now : null,
        marketingConsentVersion: values.marketingOptIn ? MARKETING_CONSENT_VERSION : null,
      },
    });
    return saved(row);
  } catch (err) {
    if (dbCode(err) !== "P2002") return unavailable(deps, "account_profile_create_failed", err);
    // Either a second request created this user's row first (done), or the username belongs to someone else.
    try {
      const row = await deps.profiles.findUnique({ where: { userId } });
      return row ? saved(row) : authFailure("USERNAME_TAKEN");
    } catch (readError) {
      return unavailable(deps, "account_profile_read_failed", readError);
    }
  }
}

export async function handleUpdateProfile(request: Request, deps: ProfileDeps): Promise<Response> {
  const start = await startWrite(request, deps);
  if ("response" in start) return start.response;
  const { userId, body, existing } = start;
  if (!existing) return noProfile();

  const { values, errors } = validateProfile(body, { create: false });
  // The policy applies to a new name only, so a later change to the lists never blocks other edits.
  const renamed = usernameKey(values.username) !== existing.usernameKey;
  if (!errors.username && renamed && checkUsername(values.username)) errors.username = FIELD_MESSAGES.usernameNotAllowed;
  if (Object.keys(errors).length > 0) return invalid(errors);

  const consent = values.marketingOptIn === existing.marketingOptIn
    ? {}
    : { marketingConsentAt: new Date((deps.now ?? Date.now)()), marketingConsentVersion: MARKETING_CONSENT_VERSION };
  try {
    const row = await deps.profiles.update({
      where: { userId },
      data: { ...values, usernameKey: usernameKey(values.username), ...consent },
    });
    return saved(row);
  } catch (err) {
    if (dbCode(err) === "P2002") return authFailure("USERNAME_TAKEN");
    if (dbCode(err) === "P2025") return noProfile();
    return unavailable(deps, "account_profile_update_failed", err);
  }
}
