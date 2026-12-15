// GET /api/auth/google/start?returnTo=/path[&reauth=1] -> 302 to the Cognito authorize URL (code flow + PKCE).
// state, the PKCE verifier and the sanitised returnTo go into the short-lived oauth cookie. The
// redirect_uri is built from the Host header checked against AUTH_ALLOWED_HOSTS, never from
// request.url (the container runs with HOSTNAME=0.0.0.0). reauth=1 (exactly) asks Google for the
// password again (prompt=login, max_age=0): the delete-account dialog uses it for Google users whose
// sign-in is older than 5 minutes.
import { oauthCookie } from "../cookies.ts";
import { allowedRequestOrigin } from "../csrf.ts";
import { buildAuthorizeUrl } from "../oauth.ts";
import { createOAuthState, serializeOAuthPayload } from "../oauthState.ts";
import { authFailure, authRedirect, errorCause } from "./common.ts";
import type { BaseDeps } from "./common.ts";

export const CALLBACK_PATH = "/api/auth/callback";
export const AUTH_ERROR_REDIRECT = "/?auth_error=google";

export type GoogleStartDeps = BaseDeps;

export async function handleGoogleStart(request: Request, deps: GoogleStartDeps): Promise<Response> {
  const origin = allowedRequestOrigin(request.headers, deps.env);
  if (!origin) return authFailure("BAD_REQUEST");

  let returnTo: string | null = null;
  let reauth = false;
  try {
    const params = new URL(request.url, "http://relative.invalid").searchParams;
    returnTo = params.get("returnTo");
    reauth = params.get("reauth") === "1";
  } catch {
    // an unreadable URL just means no returnTo
  }

  try {
    const { payload, codeChallenge } = await createOAuthState(returnTo);
    const url = buildAuthorizeUrl({ redirectUri: origin + CALLBACK_PATH, state: payload.state, codeChallenge, reauth }, { env: deps.env });
    return authRedirect(url, [oauthCookie(serializeOAuthPayload(payload), deps.env)]);
  } catch (err) {
    // Missing COGNITO_* configuration and the like: the visitor gets the generic error, the log the cause.
    deps.log("auth_google_start_failed", errorCause(err));
    return authRedirect(AUTH_ERROR_REDIRECT);
  }
}
