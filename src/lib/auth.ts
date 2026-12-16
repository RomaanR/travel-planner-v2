// Server-side auth facade (Node runtime): the one place server code asks "who is this?".
// auth() returns { userId }, so call sites stay independent of the identity provider.
//
// PUBLIC API
//   auth(): Promise<{ userId: string | null }>
//       Reads the ID-token cookie and verifies it (signature, iss, aud, token_use, exp). Signed out,
//       expired or invalid all give { userId: null }. It does NOT refresh: refresh happens in
//       middleware (src/lib/auth/session.ts).
//   auth({ checkRevoked: true })
//       Also asks Redis whether the user signed out everywhere or deleted the account after this
//       token was issued (revocation.ts; fails open). USE THIS (or requireFreshUser) on every route
//       that spends money or mutates data: itinerary-stream, saveTrip, checkout, delete.
//   getCurrentUser(): Promise<SessionUser | null>
//       SessionUser = { userId; email; emailVerified; provider: "password" | "google"; cognitoUsername; authTime?; name? }
//       userId is the Cognito `sub`. cognitoUsername is the pool username, needed for admin calls on
//       Google users (see src/lib/auth/admin.ts).
//   getCurrentUser({ checkRevoked? }) takes the same option.
//   requireUser(): Promise<SessionUser>
//       Throws AuthError (code "UNAUTHENTICATED", status 401) when signed out. API routes map it to
//       401; pages keep their own redirect() or notFound().
//   requireFreshUser(): Promise<SessionUser>
//       requireUser() with the revocation check. Preferred for spend and mutation routes.
//   isAdmin(userId): boolean
//       ADMIN_USER_ID (trimmed, the owner's Cognito sub) equals userId.
//   authFromCookies(getCookie) / userFromCookies(getCookie)
//       The same logic with an injected cookie reader (tests, non-Next callers).
//
// Other building blocks, imported from "@/lib/auth/<file>" by routes and middleware:
//   session.ts refreshSession (middleware)    cookies.ts Set-Cookie builders    csrf.ts assertSameOriginJson, sanitizeReturnTo
//   cognitoClient.ts, oauth.ts, oauthState.ts sign-in, sign-up and Google flows  emailKey.ts normalizeEmail, tombstoneKey, isDisposableEmail
//   revocation.ts isRevoked / markRevoked     admin.ts (Node only) AdminDeleteUser etc.
import { cookieNames, isAdminUserId } from "./auth/config.ts";
import type { AuthEnv } from "./auth/config.ts";
import { isRevoked } from "./auth/revocation.ts";
import { verifyIdToken } from "./auth/verify.ts";
import type { IdClaims, VerifyOptions } from "./auth/verify.ts";

export type SessionUser = {
  userId: string;
  email: string;
  emailVerified: boolean;
  provider: "password" | "google";
  cognitoUsername: string;
  /** Epoch seconds of the interactive sign-in (the ID token's auth_time), when the token carries it. */
  authTime?: number;
  /** Full name from the identity provider (Google sign-ins). Only used to prefill the profile form. */
  name?: string;
};

export class AuthError extends Error {
  code = "UNAUTHENTICATED" as const;
  status = 401 as const;
  constructor(message = "Authentication required") {
    super(message);
    this.name = "AuthError";
  }
}

export type CookieGetter = (name: string) => string | undefined;

export type AuthOptions = {
  /** Also reject a token issued before the user's latest sign-out-everywhere / account deletion. */
  checkRevoked?: boolean;
};

type FacadeOptions = Pick<VerifyOptions, "keyResolver" | "now" | "log"> & AuthOptions & {
  env?: AuthEnv;
  /** Test seam. */
  revocation?: { isRevoked(sub: string, iat?: number): Promise<boolean> };
};

async function claimsFromCookies(getCookie: CookieGetter, opts: FacadeOptions): Promise<IdClaims | null> {
  const token = getCookie(cookieNames(opts.env).id);
  const claims = token ? await verifyIdToken(token, opts) : null;
  if (claims && opts.checkRevoked) {
    const revocation = opts.revocation ?? { isRevoked };
    // auth_time (original sign-in) rather than iat: a refreshed ID token gets a new iat, so iat alone would
    // let a post-revocation refresh bring the session back. A fresh sign-in has a new auth_time and passes.
    if (await revocation.isRevoked(claims.sub, claims.auth_time ?? claims.iat)) return null;
  }
  return claims;
}

export async function authFromCookies(getCookie: CookieGetter, opts: FacadeOptions = {}): Promise<{ userId: string | null }> {
  const claims = await claimsFromCookies(getCookie, opts);
  return { userId: claims?.sub ?? null };
}

export async function userFromCookies(getCookie: CookieGetter, opts: FacadeOptions = {}): Promise<SessionUser | null> {
  const claims = await claimsFromCookies(getCookie, opts);
  if (!claims) return null;
  return {
    userId: claims.sub,
    email: typeof claims.email === "string" ? claims.email : "",
    emailVerified: claims.email_verified === true || claims.email_verified === "true",
    // Federated (Google) ID tokens carry an `identities` claim; native users do not.
    provider: claims.identities ? "google" : "password",
    cognitoUsername: typeof claims["cognito:username"] === "string" ? claims["cognito:username"] : claims.sub,
    ...(typeof claims.auth_time === "number" ? { authTime: claims.auth_time } : {}),
    ...(typeof claims.name === "string" ? { name: claims.name } : {}),
  };
}

// next/headers is imported lazily so this module can be loaded outside a Next request (tests, scripts).
async function nextCookieGetter(): Promise<CookieGetter> {
  const { cookies } = await import("next/headers");
  const store = cookies();
  return (name) => store.get(name)?.value;
}

export async function auth(options: AuthOptions = {}): Promise<{ userId: string | null }> {
  return authFromCookies(await nextCookieGetter(), options);
}

export async function getCurrentUser(options: AuthOptions = {}): Promise<SessionUser | null> {
  return userFromCookies(await nextCookieGetter(), options);
}

export async function requireUserFromCookies(getCookie: CookieGetter, opts: FacadeOptions = {}): Promise<SessionUser> {
  const user = await userFromCookies(getCookie, opts);
  if (!user) throw new AuthError();
  return user;
}

export async function requireUser(): Promise<SessionUser> {
  return requireUserFromCookies(await nextCookieGetter());
}

/** requireUser() plus the revocation check, so a spend or mutation route cannot forget it. */
export async function requireFreshUser(): Promise<SessionUser> {
  return requireUserFromCookies(await nextCookieGetter(), { checkRevoked: true });
}

export function isAdmin(userId: string | null | undefined, env: AuthEnv = process.env): boolean {
  return isAdminUserId(userId, env);
}
