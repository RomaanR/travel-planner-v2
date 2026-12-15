// POST /api/auth/resend-code { email, turnstileToken? } -> { ok: true }
// Uniform: the answer is the same whether or not the address has an account, so every Cognito failure
// about the account is swallowed (and only its error code is logged). Only an outage of Cognito itself
// is reported (503), because that does not depend on the address.
// Turnstile tokens are single-use and the code step has no fresh widget, so a token is checked only
// when one is sent; the limiters are the control here: per IP (10 per hour) and per email (5 per hour),
// both with their OWN budgets, so unauthenticated resend calls cannot use up the email budget that
// sign-up and forgot-password share.
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { verifyTurnstile } from "../../turnstile.ts";
import type { TurnstileFetch } from "../../turnstile.ts";
import { authFailure, authOk, emailField, errorCause, isCognitoError, limitFailure, parsePost, RETRY_AFTER_LONG_S, turnstileFailure, turnstileField } from "./common.ts";
import type { BaseDeps, Limiter } from "./common.ts";

export type ResendCodeDeps = BaseDeps & {
  cognito: Pick<CognitoClient, "resendConfirmationCode">;
  fetch: TurnstileFetch;
  clientIp: (headers: Headers) => string | null;
  /** Per client IP. Closed on a Redis outage. */
  limitResendIp: Limiter;
  /** Per email. Its own budget, separate from sign-up / forgot-password. Closed on a Redis outage. */
  limitResendEmail: Limiter;
};

const Body = z.object({ email: emailField, turnstileToken: turnstileField });

export async function handleResendCode(request: Request, deps: ResendCodeDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { email, turnstileToken } = parsed.data;

  if (turnstileToken) {
    const captcha = turnstileFailure(await verifyTurnstile({ token: turnstileToken, ip: deps.clientIp(request.headers), env: deps.env, fetch: deps.fetch, log: deps.log }));
    if (captcha) return captcha;
  }

  // No shared "unknown" bucket: a resend with no client IP is refused, as for sign-up.
  const ip = deps.clientIp(request.headers);
  if (!ip) return authFailure("BAD_REQUEST");
  const blocked = limitFailure(await deps.limitResendIp(ip), RETRY_AFTER_LONG_S) ?? limitFailure(await deps.limitResendEmail(email), RETRY_AFTER_LONG_S);
  if (blocked) return blocked;

  try {
    await deps.cognito.resendConfirmationCode({ email });
  } catch (err) {
    if (isCognitoError(err) && err.code === "UNAVAILABLE") {
      deps.log("auth_resend_failed", errorCause(err));
      return authFailure("UNAVAILABLE");
    }
    deps.log("auth_resend_swallowed", errorCause(err));
  }
  return authOk();
}
