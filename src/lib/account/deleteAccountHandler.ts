// POST /api/account/delete, with every dependency injected so scripts/ tests can drive it (relative
// imports with explicit .ts extensions only). The route file wires the real ones.
//
// Contract: { ok: true } | { ok: false, code, message } where code is one of
//   INVALID_CREDENTIALS (401) wrong password        REAUTH_REQUIRED (401) no session, or a Google sign-in older than 5 minutes
//   RATE_LIMITED (429)        CSRF (403/415)        BAD_REQUEST (400)     UNAVAILABLE (503) retry later
//
// Steps, in this order so a failure can simply be retried (each is idempotent):
//   1 deleteUserData (trips, profile, CostLog tombstone)  2 Cognito AdminDeleteUser
//   3 revoked marker in Redis                             4 clear the session cookies
// Failure at step 1 never touches Cognito. Failure at step 2 keeps the session cookies, so the user can
// still re-authenticate and retry. Brand rule: no "AI" in any message. Nothing sensitive is logged.
import { assertSameOriginJson, CsrfError } from "../auth/csrf.ts";
import { clearSessionCookies } from "../auth/cookies.ts";
import type { AuthEnv } from "../auth/config.ts";
import type { AuthLogger } from "../auth/log.ts";
import type { SessionUser } from "../auth.ts";
import { readBodyLimited } from "../readBody.ts";

/** A Google sign-in must be this recent to delete the account. */
export const REAUTH_MAX_AGE_S = 5 * 60;
const MAX_BODY_BYTES = 4 * 1024;
const MAX_PASSWORD_CHARS = 256;

export type DeleteAccountCode = "INVALID_CREDENTIALS" | "REAUTH_REQUIRED" | "RATE_LIMITED" | "CSRF" | "UNAVAILABLE" | "BAD_REQUEST";

const MESSAGES: Record<DeleteAccountCode, string> = {
  INVALID_CREDENTIALS: "Incorrect password.",
  REAUTH_REQUIRED: "Please sign in again to confirm this request.",
  RATE_LIMITED: "Too many attempts. Please try again later.",
  CSRF: "This request could not be verified.",
  UNAVAILABLE: "We could not complete this right now. Please try again shortly.",
  BAD_REQUEST: "That request could not be completed.",
};

export type DeleteAccountDeps = {
  env?: AuthEnv;
  /** The signed-in user, verified including the revocation check. Null when signed out. */
  getUser(): Promise<SessionUser | null>;
  limitSignInEmail(email: string): Promise<{ allowed: boolean; unavailable: boolean }>;
  /** Cognito sign-in used only to confirm the password. The returned tokens are discarded. */
  signInWithPassword(p: { email: string; password: string }): Promise<unknown>;
  deleteUserData(userId: string, email: string): Promise<void>;
  adminDeleteUser(username: string): Promise<void>;
  markRevoked(sub: string): Promise<boolean>;
  /** Clock in ms. */
  now?: () => number;
  log: AuthLogger;
};

function fail(code: DeleteAccountCode, status: number): Response {
  return Response.json({ ok: false, code, message: MESSAGES[code] }, { status, headers: { "Cache-Control": "no-store" } });
}

const errorCode = (err: unknown): string => {
  const e = err as { code?: unknown; name?: unknown } | null;
  return typeof e?.code === "string" ? e.code : typeof e?.name === "string" ? e.name : "unknown";
};

async function readPassword(request: Request): Promise<string | null> {
  try {
    const text = await readBodyLimited(request, MAX_BODY_BYTES);
    if (text === null) return null;
    const password = (JSON.parse(text) as { password?: unknown } | null)?.password;
    return typeof password === "string" && password.length > 0 && password.length <= MAX_PASSWORD_CHARS ? password : null;
  } catch {
    return null;
  }
}

/** Returns a failure Response, or null when the user has proven who they are. */
async function reauthenticate(request: Request, user: SessionUser, deps: DeleteAccountDeps): Promise<Response | null> {
  if (user.provider === "google") {
    const nowS = Math.floor((deps.now ?? Date.now)() / 1000);
    if (user.authTime === undefined || nowS - user.authTime > REAUTH_MAX_AGE_S) return fail("REAUTH_REQUIRED", 401);
    return null;
  }

  const password = await readPassword(request);
  if (password === null || !user.email) return fail("BAD_REQUEST", 400);

  const limit = await deps.limitSignInEmail(user.email);
  if (!limit.allowed && !limit.unavailable) return fail("RATE_LIMITED", 429);

  try {
    await deps.signInWithPassword({ email: user.email, password });
    return null;
  } catch (err) {
    const code = errorCode(err);
    if (code === "INVALID_CREDENTIALS") return fail("INVALID_CREDENTIALS", 401);
    if (code === "RATE_LIMITED") return fail("RATE_LIMITED", 429);
    deps.log("account_delete_reauth_failed", { cause: code });
    return fail("UNAVAILABLE", 503);
  }
}

export async function handleDeleteAccount(request: Request, deps: DeleteAccountDeps): Promise<Response> {
  try {
    assertSameOriginJson(request, deps.env);
  } catch (err) {
    if (err instanceof CsrfError) return fail("CSRF", err.status);
    throw err;
  }

  const user = await deps.getUser();
  if (!user) return fail("REAUTH_REQUIRED", 401);

  const denied = await reauthenticate(request, user, deps);
  if (denied) return denied;

  try {
    await deps.deleteUserData(user.userId, user.email);
  } catch (err) {
    deps.log("account_delete_data_failed", { cause: errorCode(err) });
    return fail("UNAVAILABLE", 503);
  }

  try {
    await deps.adminDeleteUser(user.cognitoUsername);
  } catch (err) {
    // Already gone (a retry after a lost response): the goal is met.
    if (errorCode(err) !== "UserNotFoundException") {
      deps.log("account_delete_cognito_failed", { cause: errorCode(err) });
      return fail("UNAVAILABLE", 503);
    }
  }

  // Fails open (Redis down): the user is already deleted, only the up-to-60-minute token window is affected.
  await deps.markRevoked(user.userId).catch(() => false);

  const response = Response.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  for (const cookie of clearSessionCookies(deps.env)) response.headers.append("Set-Cookie", cookie);
  return response;
}
