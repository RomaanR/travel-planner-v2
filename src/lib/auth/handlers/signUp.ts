// POST /api/auth/sign-up { email, password, turnstileToken? } -> { ok: true, status: "code_sent" }
// Order: CSRF + parse (email lower-cased here, before anything else) -> Turnstile -> sign-up limiters
// -> disposable domain -> Cognito SignUp. Sign-up cannot hide "already registered" (accepted; the
// limiters and Turnstile contain it).
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { verifyTurnstile } from "../../turnstile.ts";
import type { TurnstileFetch } from "../../turnstile.ts";
import { authFailure, authOk, cognitoFailure, emailField, limitFailure, newPasswordField, parsePost, RETRY_AFTER_LONG_S, turnstileFailure, turnstileField } from "./common.ts";
import type { BaseDeps, Limiter } from "./common.ts";

export type SignUpDeps = BaseDeps & {
  cognito: Pick<CognitoClient, "signUp">;
  fetch: TurnstileFetch;
  clientIp: (headers: Headers) => string | null;
  limitSignUpIp: Limiter;
  limitEmailAction: Limiter;
  isDisposable: (email: string) => Promise<boolean>;
};

const Body = z.object({ email: emailField, password: newPasswordField, turnstileToken: turnstileField });

export async function handleSignUp(request: Request, deps: SignUpDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { email, password, turnstileToken } = parsed.data;

  const ip = deps.clientIp(request.headers);
  const captcha = turnstileFailure(await verifyTurnstile({ token: turnstileToken, ip, env: deps.env, fetch: deps.fetch, log: deps.log }));
  if (captcha) return captcha;

  // No shared "unknown" bucket: a sign-up with no client IP is refused.
  if (!ip) return authFailure("BAD_REQUEST");
  const blocked = limitFailure(await deps.limitSignUpIp(ip), RETRY_AFTER_LONG_S) ?? limitFailure(await deps.limitEmailAction(email), RETRY_AFTER_LONG_S);
  if (blocked) return blocked;

  if (await deps.isDisposable(email)) return authFailure("DISPOSABLE_EMAIL");

  try {
    await deps.cognito.signUp({ email, password });
  } catch (err) {
    return cognitoFailure(err, deps.log, "auth_sign_up_failed");
  }
  return authOk({ status: "code_sent" });
}
