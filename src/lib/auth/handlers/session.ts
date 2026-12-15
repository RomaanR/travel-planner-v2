// GET /api/auth/session -> { userId, email, provider } or { userId: null }
// Read-only: verifies the ID cookie that middleware already refreshed. Never sets cookies, never cached.
import { cookieNames } from "../config.ts";
import { parseCookieHeader } from "../cookies.ts";
import type { IdClaims } from "../verify.ts";
import { authJson, publicUser } from "./common.ts";
import type { BaseDeps } from "./common.ts";

export type SessionDeps = BaseDeps & { verifyIdToken: (token: string) => Promise<IdClaims | null> };

export async function handleSession(request: Request, deps: SessionDeps): Promise<Response> {
  const token = parseCookieHeader(request.headers.get("cookie"))[cookieNames(deps.env).id];
  const claims = token ? await deps.verifyIdToken(token) : null;
  return authJson(claims ? publicUser(claims) : { userId: null });
}
