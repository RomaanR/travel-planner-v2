// POST /api/auth/forgot-password { email, turnstileToken? } -> { ok: true }
// Uniform like resend-code: unknown address, unconfirmed account, per-user Cognito limits and delivery
// problems all answer ok. Turnstile is enforced here (fail closed in production when unconfigured).
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { verifyTurnstile } from "../../turnstile.ts";
import type { TurnstileFetch } from "../../turnstile.ts";
import { authFailure, authOk, emailField, errorCause, isCognitoError, limitFailure, parsePost, RETRY_AFTER_LONG_S, turnstileFailure, turnstileField } from "./common.ts";
import type { BaseDeps, Limiter } from "./common.ts";

export type ForgotPasswordDeps = BaseDeps & {
  cognito: Pick<CognitoClient, "forgotPassword">;
  fetch: TurnstileFetch;
  clientIp: (headers: Headers) => string | null;
  limitEmailAction: Limiter;
};

const Body = z.object({ email: emailField, turnstileToken: turnstileField });

export async function handleForgotPassword(request: Request, deps: ForgotPasswordDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { email, turnstileToken } = parsed.data;

  const captcha = turnstileFailure(await verifyTurnstile({ token: turnstileToken, ip: deps.clientIp(request.headers), env: deps.env, fetch: deps.fetch, log: deps.log }));
  if (captcha) return captcha;

  const blocked = limitFailure(await deps.limitEmailAction(email), RETRY_AFTER_LONG_S);
  if (blocked) return blocked;

  try {
    await deps.cognito.forgotPassword({ email });
  } catch (err) {
    if (isCognitoError(err) && err.code === "UNAVAILABLE") {
      deps.log("auth_forgot_failed", errorCause(err));
      return authFailure("UNAVAILABLE");
    }
    deps.log("auth_forgot_swallowed", errorCause(err));
  }
  return authOk();
}
