// POST /api/auth/reset-password { email, code, newPassword } -> { ok: true }
// An unknown address answers CODE_MISMATCH (not INVALID_CREDENTIALS), so it looks like a wrong code.
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { authOk, cognitoFailure, codeField, emailField, limitFailure, newPasswordField, parsePost, RETRY_AFTER_LONG_S } from "./common.ts";
import type { BaseDeps, Limiter } from "./common.ts";

export type ResetPasswordDeps = BaseDeps & {
  cognito: Pick<CognitoClient, "confirmForgotPassword">;
  limitCodeVerify: Limiter;
};

const Body = z.object({ email: emailField, code: codeField, newPassword: newPasswordField });

export async function handleResetPassword(request: Request, deps: ResetPasswordDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { email, code, newPassword } = parsed.data;

  const blocked = limitFailure(await deps.limitCodeVerify(email), RETRY_AFTER_LONG_S);
  if (blocked) return blocked;

  try {
    await deps.cognito.confirmForgotPassword({ email, code, newPassword });
  } catch (err) {
    return cognitoFailure(err, deps.log, "auth_reset_failed", { INVALID_CREDENTIALS: "CODE_MISMATCH", USER_NOT_CONFIRMED: "CODE_MISMATCH", INVALID_REQUEST: "CODE_MISMATCH" });
  }
  return authOk();
}
