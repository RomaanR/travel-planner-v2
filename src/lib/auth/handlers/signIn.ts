// POST /api/auth/sign-in { email, password } -> { ok: true, user: { userId, email, provider } } + Set-Cookie
// Wrong password and unknown user are both INVALID_CREDENTIALS. An unconfirmed account answers
// USER_NOT_CONFIRMED (401) so the UI can move to the code step, and a new code is sent silently.
// The limiters are fail-open: only a real limit hit blocks a sign-in.
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { CognitoError } from "../cognitoError.ts";
import { authFailure, authOk, cognitoFailure, emailField, errorCause, limitFailure, parsePost, publicUser, RETRY_AFTER_SHORT_S } from "./common.ts";
import type { BaseDeps, Limiter } from "./common.ts";
import { establishSession } from "./establishSession.ts";
import type { EstablishDeps } from "./establishSession.ts";

export type SignInDeps = BaseDeps & EstablishDeps & {
  cognito: Pick<CognitoClient, "signInWithPassword" | "resendConfirmationCode">;
  clientIp: (headers: Headers) => string | null;
  limitSignInIp: Limiter;
  limitSignInEmail: Limiter;
  /** Used only to bound the silent resend for an unconfirmed account (the resend budget, not the sign-up one). */
  limitResendEmail: Limiter;
};

// The policy is enforced at sign-up; here any non-empty value may be a legitimate older password.
const Body = z.object({ email: emailField, password: z.string().min(1).max(128) });

export async function handleSignIn(request: Request, deps: SignInDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { email, password } = parsed.data;

  const ip = deps.clientIp(request.headers);
  const blocked =
    (ip ? limitFailure(await deps.limitSignInIp(ip), RETRY_AFTER_SHORT_S) : null) ??
    limitFailure(await deps.limitSignInEmail(email), RETRY_AFTER_SHORT_S);
  if (blocked) return blocked;

  let tokens: Awaited<ReturnType<CognitoClient["signInWithPassword"]>>;
  try {
    tokens = await deps.cognito.signInWithPassword({ email, password });
  } catch (err) {
    if (err instanceof CognitoError && err.code === "USER_NOT_CONFIRMED") {
      await resendQuietly(deps, email);
      return authFailure("USER_NOT_CONFIRMED");
    }
    return cognitoFailure(err, deps.log, "auth_sign_in_failed");
  }

  const session = await establishSession(tokens, deps);
  if (!session.ok) return authFailure("UNAVAILABLE");
  return authOk({ user: publicUser(session.claims) }, { cookies: session.cookies });
}

async function resendQuietly(deps: SignInDeps, email: string): Promise<void> {
  try {
    if (!(await deps.limitResendEmail(email)).allowed) return;
    await deps.cognito.resendConfirmationCode({ email });
  } catch (err) {
    deps.log("auth_sign_in_resend_failed", errorCause(err));
  }
}
