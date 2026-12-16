// POST /api/account/password { currentPassword, newPassword } -> { ok, otherSessionsEnded, signedOut,
// uncertain? }, with every dependency injected (scripts/test-account-password.mjs). The route file wires the real ones.
//
// The session holds no access token, so the current password is exchanged for one, the password is changed,
// every session is ended at Cognito, and this browser is signed in again with the new password. Once the
// password has changed, or may have, the answer is never a failure. Nothing sensitive is logged.
import { z } from "zod";
import { checkPassword } from "../../components/auth/authFlow.ts";
import type { CognitoClient } from "../auth/cognitoClient.ts";
import { clearSessionCookies, sessionCookies } from "../auth/cookies.ts";
import { authFailure, authJson, authOk, cognitoFailure, errorCause, isCognitoError, limitFailure, parsePost, RETRY_AFTER_SHORT_S } from "../auth/handlers/common.ts";
import type { BaseDeps, Limiter } from "../auth/handlers/common.ts";
import type { IdClaims } from "../auth/verify.ts";
import type { SessionUser } from "../auth.ts";
import { FIELD_MESSAGES } from "./profileRules.ts";

/** Accounts made with Google have no password here. A Google sign-in linked to an email account keeps its own. */
export const hasPassword = (cognitoUsername: string): boolean => !/^google_/i.test(cognitoUsername);

export type PasswordDeps = BaseDeps & {
  /** The signed-in user, verified including the revocation check. */
  getUser(): Promise<SessionUser | null>;
  /** Per user id. Fails closed. */
  limitPasswordChange: Limiter;
  limitSignInEmail: Limiter;
  cognito: Pick<CognitoClient, "signInWithPassword" | "changePassword">;
  verifyIdToken: (token: string) => Promise<IdClaims | null>;
  adminUserGlobalSignOut: (username: string) => Promise<void>;
  markRevoked: (sub: string, at?: number) => Promise<boolean>;
};

const Body = z.object({ currentPassword: z.string().min(1).max(256), newPassword: z.string().max(256) });

const MAX_NEW_PASSWORD = 128;

const invalidNewPassword = (message: string) =>
  authJson({ ok: false, code: "VALIDATION", message: "Please check the highlighted fields.", fields: { newPassword: message } }, { status: 400 });

export async function handleChangePassword(request: Request, deps: PasswordDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { currentPassword, newPassword } = parsed.data;

  const user = await deps.getUser();
  if (!user) return authFailure("REAUTH_REQUIRED");
  if (!hasPassword(user.cognitoUsername)) return authFailure("ACCOUNT_USES_GOOGLE");
  if (!user.email) return authFailure("BAD_REQUEST");
  if (!checkPassword(newPassword).valid || newPassword.length > MAX_NEW_PASSWORD) return invalidNewPassword(FIELD_MESSAGES.newPasswordRule);
  if (newPassword === currentPassword) return invalidNewPassword(FIELD_MESSAGES.newPasswordSame);

  const blocked =
    limitFailure(await deps.limitPasswordChange(user.userId), RETRY_AFTER_SHORT_S) ??
    limitFailure(await deps.limitSignInEmail(user.email), RETRY_AFTER_SHORT_S);
  if (blocked) return blocked;

  /** Tokens for this user and nobody else, or null. */
  const signIn = async (password: string) => {
    const tokens = await deps.cognito.signInWithPassword({ email: user.email, password });
    const claims = await deps.verifyIdToken(tokens.idToken);
    return claims && claims.sub === user.userId ? { tokens, claims } : null;
  };

  let current: Awaited<ReturnType<typeof signIn>>;
  try {
    current = await signIn(currentPassword);
  } catch (err) {
    return cognitoFailure(err, deps.log, "account_password_reauth_failed");
  }
  if (!current) {
    deps.log("account_password_reauth_failed", { cause: "id_token" });
    return authFailure("UNAVAILABLE");
  }

  let uncertain = false;
  try {
    await deps.cognito.changePassword({ accessToken: current.tokens.accessToken, previousPassword: currentPassword, proposedPassword: newPassword });
  } catch (err) {
    const failed = () => cognitoFailure(err, deps.log, "account_password_change_failed");
    if (isCognitoError(err) && err.code !== "UNAVAILABLE") return failed(); // Cognito said no
    // With no answer the change may still have happened: the new password tells. Only its rejection
    // proves that nothing changed.
    try {
      uncertain = !(await signIn(newPassword));
    } catch (probe) {
      if (isCognitoError(probe) && probe.code === "INVALID_CREDENTIALS") return failed();
      uncertain = true;
    }
    if (uncertain) deps.log("account_password_change_uncertain", errorCause(err));
  }

  // ── The password has, or may have, changed: nothing below may report a failure. ──
  let otherSessionsEnded = true;
  try {
    await deps.adminUserGlobalSignOut(user.cognitoUsername);
  } catch (err) {
    otherSessionsEnded = false;
    deps.log("account_password_global_sign_out_failed", errorCause(err));
  }

  // When unsure which password now applies, do not try one: sign this browser out instead.
  if (!uncertain) {
    try {
      const fresh = await signIn(newPassword);
      if (fresh) {
        const cookies = sessionCookies({ idToken: fresh.tokens.idToken, refreshToken: fresh.tokens.refreshToken }, deps.env);
        // Marked one second before this sign-in: every older token is refused and the new one is not.
        const signedInAt = fresh.claims.auth_time ?? fresh.claims.iat;
        if (signedInAt !== undefined) await deps.markRevoked(user.userId, signedInAt - 1).catch(() => false);
        return authOk({ otherSessionsEnded, signedOut: false }, { cookies });
      }
      deps.log("account_password_resign_in_failed", { cause: "id_token" });
    } catch (err) {
      deps.log("account_password_resign_in_failed", errorCause(err));
    }
  }
  await deps.markRevoked(user.userId).catch(() => false);
  return authOk({ otherSessionsEnded, signedOut: true, ...(uncertain ? { uncertain } : {}) }, { cookies: clearSessionCookies(deps.env) });
}
