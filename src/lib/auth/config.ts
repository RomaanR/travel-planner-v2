// Auth configuration: environment readers, cookie names and the Cognito issuer URL.
// Everything is read lazily, at call time and never at import time, so a build (or a Clerk-only
// deployment) without the COGNITO_* variables still works. Edge-safe and loadable directly by node --test.
import { authWarn } from "./log.ts";

export type AuthEnv = Record<string, string | undefined>;

export type CognitoConfig = {
  region: string;
  userPoolId: string;
  clientId: string;
  clientSecret: string;
  /** Hosted-UI / OAuth domain, host only, e.g. "auth.travalbee.com". */
  domain: string;
};

export type CookieNames = {
  /** ID token (a JWT). */
  id: string;
  /** Refresh token. */
  refresh: string;
  /** Transient OAuth state + PKCE verifier. */
  oauth: string;
};

/** Thrown when a required variable is missing. Names the variables, never any value. */
export class AuthConfigError extends Error {
  missing: string[];
  constructor(missing: string[]) {
    super(`Cognito is not configured: missing ${missing.join(", ")}`);
    this.name = "AuthConfigError";
    this.missing = missing;
  }
}

/**
 * Strict mode (Secure cookies, __Host- names, https-only origin allow-list) is the DEFAULT. It is
 * relaxed only when NODE_ENV is exactly "development" or "test"; an unset or misspelled NODE_ENV
 * stays strict. (Named isProduction for the call sites: it means "not a relaxed environment".)
 */
export function isProduction(env: AuthEnv = process.env): boolean {
  return env.NODE_ENV !== "development" && env.NODE_ENV !== "test";
}

/**
 * Strict mode uses the __Host- prefix (forces Secure, Path=/, no Domain) on all three cookies.
 * Development and test use unprefixed names because Safari rejects Secure cookies on http://localhost.
 */
export function cookieNames(env: AuthEnv = process.env): CookieNames {
  return isProduction(env)
    ? { id: "__Host-tb-id", refresh: "__Host-tb-rt", oauth: "__Host-tb-oauth" }
    : { id: "tb-id", refresh: "tb-rt", oauth: "tb-oauth" };
}

export function readCognitoConfig(env: AuthEnv = process.env): CognitoConfig {
  const read = (name: string) => env[name]?.trim() ?? "";
  const values = {
    region: read("COGNITO_REGION"),
    userPoolId: read("COGNITO_USER_POOL_ID"),
    clientId: read("COGNITO_CLIENT_ID"),
    clientSecret: read("COGNITO_CLIENT_SECRET"),
    domain: read("COGNITO_DOMAIN"),
  };
  const names: Record<keyof CognitoConfig, string> = {
    region: "COGNITO_REGION",
    userPoolId: "COGNITO_USER_POOL_ID",
    clientId: "COGNITO_CLIENT_ID",
    clientSecret: "COGNITO_CLIENT_SECRET",
    domain: "COGNITO_DOMAIN",
  };
  const missing = (Object.keys(values) as (keyof CognitoConfig)[]).filter((k) => !values[k]).map((k) => names[k]);
  if (missing.length > 0) throw new AuthConfigError(missing);
  // A scheme or trailing slash on the domain would build a broken URL; keep the host only.
  return { ...values, domain: values.domain.replace(/^https?:\/\//i, "").replace(/\/+$/, "") };
}

export function issuerUrl(region: string, userPoolId: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
}

export function cognitoApiUrl(region: string): string {
  return `https://cognito-idp.${region}.amazonaws.com/`;
}

/**
 * Hosts this deployment answers for: AUTH_ALLOWED_HOSTS (comma list, host[:port], lower-cased) plus
 * localhost:3000 in development and test. Empty in strict mode when the variable is unset, which makes
 * every origin check fail closed (and is logged: that is a deployment mistake).
 */
export function allowedHosts(env: AuthEnv = process.env): string[] {
  const hosts = (env.AUTH_ALLOWED_HOSTS ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  if (!isProduction(env)) hosts.push("localhost:3000");
  else if (hosts.length === 0) authWarn("auth_allowed_hosts_empty", { cause: "AUTH_ALLOWED_HOSTS" });
  return hosts;
}

/** True when `userId` is the configured admin. ADMIN_USER_ID is trimmed (Vercel and SSM values can carry a newline). */
export function isAdminUserId(userId: string | null | undefined, env: AuthEnv = process.env): boolean {
  const adminId = env.ADMIN_USER_ID?.trim();
  return !!adminId && userId === adminId;
}

/** The pepper to use, or "" when it is unset, blank or still the Terraform placeholder ("PLACEHOLDER-set-me"). */
export function usablePepper(raw: string | undefined): string {
  const pepper = raw?.trim() ?? "";
  return pepper && !/^PLACEHOLDER/i.test(pepper) ? pepper : "";
}

/**
 * Names (never values) of the auth settings that are missing in strict (production) mode. Empty in
 * development and test, where a partly configured auth is normal.
 */
export function authConfigProblems(env: AuthEnv = process.env): string[] {
  if (!isProduction(env)) return [];
  const missing = ["COGNITO_REGION", "COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID", "COGNITO_CLIENT_SECRET", "COGNITO_DOMAIN", "AUTH_ALLOWED_HOSTS"]
    .filter((name) => !env[name]?.trim());
  if (!usablePepper(env.EMAIL_HASH_PEPPER)) missing.push("EMAIL_HASH_PEPPER");
  return missing;
}
