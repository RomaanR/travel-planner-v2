// The decision half of src/middleware.ts, kept free of Next so scripts/test-auth-routes-middleware.mjs
// can run it. Edge-safe (no Node APIs). Pairs with refreshSession() in session.ts.
//
//   decideMiddleware(input) -> { action: "reject", status: 413 }
//                            | { action: "next", setCookies, requestCookieHeader? }
//
// requestCookieHeader is present only when the session cookies changed; "" means "drop the Cookie
// header". It is forwarded to the page so Server Components in the same request see a fresh ID token.
import type { AuthEnv } from "./config.ts";
import type { FetchLike } from "./cognitoClient.ts";
import { authWarn } from "./log.ts";
import type { AuthLogger } from "./log.ts";
import { refreshSession } from "./session.ts";
import type { RefreshSessionInput } from "./session.ts";

/** Next buffers the whole body of a request that passes through middleware; answer a polite 413 first. */
export const MAX_BODY_BYTES = 1024 * 1024;

export type MiddlewareDecision =
  | { action: "reject"; status: 413 }
  | { action: "next"; setCookies: string[]; requestCookieHeader?: string };

/**
 * sign-out clears the session cookies itself. A refreshed ID cookie from here would be a second
 * Set-Cookie for the same name, and whichever the browser sees last wins; so for this route the
 * refresh only rewrites the request's Cookie header (the handler needs the fresh token to verify
 * "sign out everywhere") and sets nothing on the response.
 */
export const SIGN_OUT_PATH = "/api/auth/sign-out";
/** The password change issues (or clears) the session cookies itself, for the same reason. */
export const PASSWORD_PATH = "/api/account/password";
const OWN_COOKIE_PATHS = new Set([SIGN_OUT_PATH, PASSWORD_PATH]);

export type MiddlewareInput = {
  contentLength: string | null;
  cookieHeader: string | null;
  /** Request path, e.g. "/api/auth/session". */
  pathname?: string;
  fetch: FetchLike;
  env?: AuthEnv;
  now?: Date;
  keyResolver?: RefreshSessionInput["keyResolver"];
  log?: AuthLogger;
};

export async function decideMiddleware(input: MiddlewareInput): Promise<MiddlewareDecision> {
  if (Number(input.contentLength) > MAX_BODY_BYTES) return { action: "reject", status: 413 };
  try {
    const session = await refreshSession({
      cookies: input.cookieHeader,
      fetch: input.fetch,
      env: input.env,
      now: input.now,
      keyResolver: input.keyResolver,
      log: input.log,
    });
    return {
      action: "next",
      setCookies: OWN_COOKIE_PATHS.has(input.pathname ?? "") ? [] : session.setCookies,
      ...(session.requestCookieHeader !== undefined ? { requestCookieHeader: session.requestCookieHeader } : {}),
    };
  } catch (err) {
    // The session layer fails closed on its own; this is the last guard so a bug there never takes pages down.
    (input.log ?? authWarn)("auth_middleware_failed", { cause: err instanceof Error ? err.name : "unknown" });
    return { action: "next", setCookies: [] };
  }
}
