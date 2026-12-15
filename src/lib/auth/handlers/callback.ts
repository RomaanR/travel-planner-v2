// GET /api/auth/callback?code&state (or ?error&error_description) -> 302 to the stored returnTo.
//
// - the `state` must match the oauth cookie (constant time) before the code is exchanged
// - the oauth cookie is always cleared; the session cookies are set only after the ID token verifies
// - Cognito's post-linking quirk ("Already found an entry for username ...") restarts authorize ONCE,
//   guarded by the `retried` flag in a fresh oauth cookie. That error redirect carries no usable state,
//   so the retry is allowed on the strength of the oauth cookie alone: it only restarts a flow whose
//   own new state and verifier are bound to this browser, so it cannot be used to inject a login.
// - every other failure goes to /?auth_error=google with no details in the URL
import { cookieNames } from "../config.ts";
import type { AuthTokens } from "../cognitoClient.ts";
import { clearOauthCookie, oauthCookie, parseCookieHeader } from "../cookies.ts";
import { allowedRequestOrigin } from "../csrf.ts";
import { buildAuthorizeUrl, isLinkRetryError } from "../oauth.ts";
import { createOAuthState, parseOAuthPayload, serializeOAuthPayload, stateMatches } from "../oauthState.ts";
import { authRedirect, errorCause } from "./common.ts";
import { CALLBACK_PATH, AUTH_ERROR_REDIRECT } from "./googleStart.ts";
import { establishSession } from "./establishSession.ts";
import type { EstablishDeps } from "./establishSession.ts";

export type CallbackDeps = EstablishDeps & {
  exchangeCode: (p: { code: string; codeVerifier: string; redirectUri: string }) => Promise<AuthTokens>;
};

const MAX_PARAM_LENGTH = 2048;

export async function handleCallback(request: Request, deps: CallbackDeps): Promise<Response> {
  const fail = () => authRedirect(AUTH_ERROR_REDIRECT, [clearOauthCookie(deps.env)]);

  const origin = allowedRequestOrigin(request.headers, deps.env);
  const jar = parseCookieHeader(request.headers.get("cookie"));
  const payload = parseOAuthPayload(jar[cookieNames(deps.env).oauth]);
  if (!origin || !payload) return fail();

  let params: URLSearchParams;
  try {
    params = new URL(request.url, "http://relative.invalid").searchParams;
  } catch {
    return fail();
  }
  const redirectUri = origin + CALLBACK_PATH;

  const error = params.get("error");
  if (error !== null) {
    if (!payload.retried && isLinkRetryError(params.get("error_description"))) {
      try {
        const next = await createOAuthState(payload.returnTo);
        next.payload.retried = true;
        const url = buildAuthorizeUrl({ redirectUri, state: next.payload.state, codeChallenge: next.codeChallenge }, { env: deps.env });
        return authRedirect(url, [oauthCookie(serializeOAuthPayload(next.payload), deps.env)]);
      } catch (err) {
        deps.log("auth_google_retry_failed", errorCause(err));
        return fail();
      }
    }
    deps.log("auth_google_callback_error", { cause: "provider_error" });
    return fail();
  }

  const code = params.get("code");
  const state = params.get("state");
  if (!code || code.length > MAX_PARAM_LENGTH || !stateMatches(payload.state, state)) {
    deps.log("auth_google_callback_rejected", { cause: !code ? "no_code" : "state" });
    return fail();
  }

  let tokens: AuthTokens;
  try {
    tokens = await deps.exchangeCode({ code, codeVerifier: payload.verifier, redirectUri });
  } catch (err) {
    deps.log("auth_google_exchange_failed", errorCause(err));
    return fail();
  }

  const session = await establishSession(tokens, deps);
  if (!session.ok) return fail();
  return authRedirect(payload.returnTo, [clearOauthCookie(deps.env), ...session.cookies]);
}
