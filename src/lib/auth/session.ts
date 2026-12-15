// Session resolution with transparent refresh. Pure and Edge-safe: middleware (later) calls it
// once per request and applies the result; it is NOT wired into src/middleware.ts yet.
//
// PUBLIC API
//   refreshSession(input): Promise<SessionResult>
//     input.cookies   the raw `Cookie` request header (string), or a name -> value record
//     input.fetch     fetch used for the Cognito refresh call (injectable)
//     input.now       optional Date for expiry checks (default: now)
//     input.env, input.keyResolver, input.log   optional test seams
//   SessionResult = {
//     userId: string | null;      // Cognito `sub` of a verified ID token, else null (guest)
//     setCookies: string[];       // Set-Cookie strings to add to the response ([] = no change)
//     requestCookieHeader?: string; // replacement Cookie request header, present only when the
//                                   // cookies changed (may be "": drop the header); forward it with
//                                   // NextResponse.next({ request: { headers } }) so Server
//                                   // Components in the same request see the fresh ID token
//   }
//
// Behaviour
//   valid ID token                        -> { userId }, no cookie changes
//   expired ID token + refresh cookie     -> REFRESH_TOKEN_AUTH (SECRET_HASH over the cognito:username of the
//                                            signature-verified expired token); on success a new ID cookie, plus
//                                            a new refresh cookie only if Cognito returned one (it does not rotate today)
//   invalid ID token (bad signature, wrong issuer/audience, not an ID token...) -> cookies cleared, NO Cognito call
//   refresh definitively rejected         -> clear-cookie strings, userId null (continue as guest)
//   refresh failed for any other reason (network, timeout, 5xx, throttling, config) -> userId null, cookies left
//                                            alone so a Cognito blip cannot sign everybody out
//   JWKS / config unavailable             -> userId null, cookies left alone
import { clearSessionCookies, idTokenCookie, parseCookieHeader, refreshTokenCookie, rewriteCookieHeader } from "./cookies.ts";
import { cookieNames } from "./config.ts";
import type { AuthEnv } from "./config.ts";
import { createCognitoClient } from "./cognitoClient.ts";
import type { FetchLike } from "./cognitoClient.ts";
import { authWarn } from "./log.ts";
import type { AuthLogger } from "./log.ts";
import { CognitoError } from "./cognitoError.ts";
import { verifyIdTokenDetailed } from "./verify.ts";
import type { VerifyOptions } from "./verify.ts";

export type SessionResult = {
  userId: string | null;
  setCookies: string[];
  requestCookieHeader?: string;
};

export type RefreshSessionInput = {
  cookies: string | Record<string, string> | null | undefined;
  fetch: FetchLike;
  now?: Date;
  env?: AuthEnv;
  keyResolver?: VerifyOptions["keyResolver"];
  log?: AuthLogger;
  /** Cognito refresh timeout in ms (default 3000: middleware sits on the request path). */
  timeoutMs?: number;
};

// Middleware sits on the request path: a slow Cognito must not stall page loads.
const REFRESH_TIMEOUT_MS = 3000;

function toCookieHeader(cookies: RefreshSessionInput["cookies"]): string {
  if (!cookies) return "";
  if (typeof cookies === "string") return cookies;
  return Object.entries(cookies).map(([name, value]) => `${name}=${value}`).join("; ");
}

export async function refreshSession(input: RefreshSessionInput): Promise<SessionResult> {
  const env = input.env ?? process.env;
  const names = cookieNames(env);
  const header = toCookieHeader(input.cookies);
  const jar = parseCookieHeader(header);
  const idToken = jar[names.id];
  const refreshToken = jar[names.refresh];
  const verifyOpts: VerifyOptions = { env, now: input.now, keyResolver: input.keyResolver, log: input.log };

  if (!idToken && !refreshToken) return { userId: null, setCookies: [] };

  const guest = (clearIt: boolean): SessionResult => {
    if (!clearIt) return { userId: null, setCookies: [] };
    return {
      userId: null,
      setCookies: clearSessionCookies(env),
      requestCookieHeader: rewriteCookieHeader(header, { [names.id]: null, [names.refresh]: null }),
    };
  };

  let username: string | null = null;
  if (idToken) {
    const current = await verifyIdTokenDetailed(idToken, verifyOpts);
    if (current.ok) return { userId: current.claims.sub, setCookies: [] };
    if (current.reason === "unavailable") return guest(false);
    // A token that is not a genuine, merely expired ID token is never sent to Cognito.
    if (current.reason === "invalid") return guest(true);
    username = current.username;
  }

  // A refresh cookie with no ID cookie cannot be refreshed: SECRET_HASH needs the username that is
  // only found inside the ID token. That session is dead, so it is cleared.
  if (!refreshToken || !username) return guest(true);

  const log = input.log ?? authWarn;
  const client = createCognitoClient({ env, fetch: input.fetch, timeoutMs: input.timeoutMs ?? REFRESH_TIMEOUT_MS });
  let refreshed: Awaited<ReturnType<typeof client.refreshTokens>>;
  try {
    refreshed = await client.refreshTokens({ username, refreshToken });
  } catch (err) {
    // Only a definitive "no" ends the session. Anything else is Cognito or the network having a bad moment.
    if (err instanceof CognitoError && err.code === "INVALID_CREDENTIALS") return guest(true);
    log("auth_refresh_failed", { cause: err instanceof CognitoError ? err.code : "error" });
    return guest(false);
  }

  const verified = await verifyIdTokenDetailed(refreshed.idToken, verifyOpts);
  if (!verified.ok) {
    // Cognito answered but the token does not check out: do not trust it, but do not destroy the session either.
    log("auth_refresh_unverifiable", { cause: verified.reason });
    return guest(false);
  }

  const setCookies = [idTokenCookie(refreshed.idToken, env)];
  const changes: Record<string, string> = { [names.id]: refreshed.idToken };
  if (refreshed.refreshToken) {
    // Forward-compatible with refresh-token rotation.
    setCookies.push(refreshTokenCookie(refreshed.refreshToken, env));
    changes[names.refresh] = refreshed.refreshToken;
  }
  return { userId: verified.claims.sub, setCookies, requestCookieHeader: rewriteCookieHeader(header, changes) };
}
