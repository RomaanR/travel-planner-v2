// POST /api/auth/confirm { email, code } -> { ok: true }
// Confirms the address only; it does NOT sign in. The UI signs in next with the password it still holds
// in memory. An unknown address, an already-confirmed one and a wrong code all answer CODE_MISMATCH.
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { authOk, cognitoFailure, codeField, emailField, limitFailure, parsePost, RETRY_AFTER_LONG_S } from "./common.ts";
import type { BaseDeps, Limiter } from "./common.ts";

export type ConfirmDeps = BaseDeps & {
  cognito: Pick<CognitoClient, "confirmSignUp">;
  limitCodeVerify: Limiter;
};

const Body = z.object({ email: emailField, code: codeField });

export async function handleConfirm(request: Request, deps: ConfirmDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;
  const { email, code } = parsed.data;

  const blocked = limitFailure(await deps.limitCodeVerify(email), RETRY_AFTER_LONG_S);
  if (blocked) return blocked;

  try {
    await deps.cognito.confirmSignUp({ email, code });
  } catch (err) {
    return cognitoFailure(err, deps.log, "auth_confirm_failed", { INVALID_CREDENTIALS: "CODE_MISMATCH", INVALID_REQUEST: "CODE_MISMATCH" });
  }
  return authOk();
}
