// Turns freshly issued Cognito tokens into session cookies. Shared by sign-in and the Google callback.
// The ID token is verified BEFORE any cookie is built (a token that does not verify sets nothing); the
// access token is discarded. The profile upsert is best-effort: profiles are also created lazily
// elsewhere, so a database hiccup must not block signing in.
import { sessionCookies } from "../cookies.ts";
import type { AuthEnv } from "../config.ts";
import type { AuthLogger } from "../log.ts";
import type { IdClaims } from "../verify.ts";
import { errorCause } from "./common.ts";

export type EstablishDeps = {
  env: AuthEnv;
  log: AuthLogger;
  verifyIdToken: (token: string) => Promise<IdClaims | null>;
  ensureProfile: (sub: string) => Promise<void>;
};

export async function establishSession(
  tokens: { idToken: string; refreshToken: string },
  deps: EstablishDeps,
): Promise<{ ok: true; claims: IdClaims; cookies: string[] } | { ok: false }> {
  const claims = await deps.verifyIdToken(tokens.idToken);
  if (!claims) {
    deps.log("auth_session_unverified", { cause: "id_token" });
    return { ok: false };
  }
  let cookies: string[];
  try {
    cookies = sessionCookies({ idToken: tokens.idToken, refreshToken: tokens.refreshToken }, deps.env);
  } catch (err) {
    // A token with characters that cannot go in a cookie: never set a partial session.
    deps.log("auth_session_cookie_failed", errorCause(err));
    return { ok: false };
  }
  try {
    await deps.ensureProfile(claims.sub);
  } catch (err) {
    deps.log("auth_profile_upsert_failed", errorCause(err));
  }
  return { ok: true, claims, cookies };
}
