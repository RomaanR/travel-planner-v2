// POST /api/auth/sign-out { everywhere?: boolean } -> { ok: true }
// Always clears the session cookies. The refresh token is revoked at Cognito (failures ignored: the
// cookie is gone either way). everywhere=true additionally needs a verified session: it signs the user
// out of every device (AdminUserGlobalSignOut) and marks the sub revoked so still-valid ID tokens stop
// working on spend and mutation routes (revocation.ts). Without a verified session that request is
// answered 401, with the cookies cleared all the same.
// /api/auth/* is outside the middleware matcher, so an ID cookie that expired since the last page
// load is not refreshed here and counts as "no session" for the everywhere case.
import { z } from "zod";
import type { CognitoClient } from "../cognitoClient.ts";
import { clearSessionCookies, parseCookieHeader } from "../cookies.ts";
import { cookieNames } from "../config.ts";
import type { IdClaims } from "../verify.ts";
import { authFailure, authOk, errorCause, parsePost } from "./common.ts";
import type { BaseDeps } from "./common.ts";

export type SignOutDeps = BaseDeps & {
  cognito: Pick<CognitoClient, "revokeToken">;
  verifyIdToken: (token: string) => Promise<IdClaims | null>;
  adminUserGlobalSignOut: (username: string) => Promise<void>;
  markRevoked: (sub: string) => Promise<boolean>;
};

const Body = z.object({ everywhere: z.boolean().optional() });

export async function handleSignOut(request: Request, deps: SignOutDeps): Promise<Response> {
  const parsed = await parsePost(request, deps.env, Body);
  if (!parsed.ok) return parsed.response;

  const cleared = clearSessionCookies(deps.env);
  const names = cookieNames(deps.env);
  const jar = parseCookieHeader(request.headers.get("cookie"));

  let claims: IdClaims | null = null;
  if (parsed.data.everywhere) {
    claims = jar[names.id] ? await deps.verifyIdToken(jar[names.id]) : null;
  }

  const refreshToken = jar[names.refresh];
  if (refreshToken) {
    try {
      await deps.cognito.revokeToken({ refreshToken });
    } catch (err) {
      deps.log("auth_sign_out_revoke_failed", errorCause(err));
    }
  }

  if (!parsed.data.everywhere) return authOk({}, { cookies: cleared });
  if (!claims) return authFailure("INVALID_CREDENTIALS", { cookies: cleared });

  const username = typeof claims["cognito:username"] === "string" ? claims["cognito:username"] : claims.sub;
  let signedOutEverywhere = true;
  try {
    await deps.adminUserGlobalSignOut(username);
  } catch (err) {
    signedOutEverywhere = false;
    deps.log("auth_global_sign_out_failed", errorCause(err));
  }
  // Even if the Cognito call failed, mark the sub so this device's other tokens stop working.
  await deps.markRevoked(claims.sub);
  return signedOutEverywhere ? authOk({}, { cookies: cleared }) : authFailure("UNAVAILABLE", { cookies: cleared });
}
