// Pure Set-Cookie builders and Cookie-header helpers. Host-only (never a Domain attribute), HttpOnly,
// SameSite=Lax, Path=/, and Secure everywhere except outside production (Safari rejects Secure
// cookies on http://localhost). Edge-safe.
import { cookieNames, isProduction } from "./config.ts";
import type { AuthEnv } from "./config.ts";

/** Session cookies live 30 days, longer than the 60-minute ID token, so middleware still sees an expired token and can refresh it. */
export const SESSION_MAX_AGE_S = 30 * 24 * 60 * 60;
export const OAUTH_MAX_AGE_S = 10 * 60;

// RFC 6265 cookie-octet: no controls, whitespace, double quote, comma, semicolon or backslash.
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]*$/;

function serialize(name: string, value: string, maxAge: number, env: AuthEnv): string {
  if (!COOKIE_VALUE.test(value)) throw new Error("Invalid cookie value");
  const secure = isProduction(env) ? "; Secure" : "";
  return `${name}=${value}; Max-Age=${maxAge}; Path=/; HttpOnly${secure}; SameSite=Lax`;
}

export function idTokenCookie(idToken: string, env: AuthEnv = process.env): string {
  return serialize(cookieNames(env).id, idToken, SESSION_MAX_AGE_S, env);
}

export function refreshTokenCookie(refreshToken: string, env: AuthEnv = process.env): string {
  return serialize(cookieNames(env).refresh, refreshToken, SESSION_MAX_AGE_S, env);
}

/** Both session cookies, for a fresh sign-in. */
export function sessionCookies(tokens: { idToken: string; refreshToken: string }, env: AuthEnv = process.env): string[] {
  return [idTokenCookie(tokens.idToken, env), refreshTokenCookie(tokens.refreshToken, env)];
}

/** `value` must already be cookie-safe (oauthState.ts serialises to base64url). */
export function oauthCookie(value: string, env: AuthEnv = process.env): string {
  return serialize(cookieNames(env).oauth, value, OAUTH_MAX_AGE_S, env);
}

/** Expires a cookie. The attributes must match the ones it was set with or the browser keeps it. */
export function clearCookie(name: string, env: AuthEnv = process.env): string {
  const secure = isProduction(env) ? "; Secure" : "";
  return `${name}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/; HttpOnly${secure}; SameSite=Lax`;
}

export function clearSessionCookies(env: AuthEnv = process.env): string[] {
  const names = cookieNames(env);
  return [clearCookie(names.id, env), clearCookie(names.refresh, env)];
}

export function clearOauthCookie(env: AuthEnv = process.env): string {
  return clearCookie(cookieNames(env).oauth, env);
}

/** Parses a Cookie request header into name/value pairs. The first occurrence of a name wins. */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 1) continue;
    const name = part.slice(0, eq).trim();
    if (name && !Object.prototype.hasOwnProperty.call(out, name)) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Rewrites a Cookie request header: a string value replaces that cookie (every duplicate collapses
 * into the first position, or it is appended if absent), null removes EVERY occurrence of it, and
 * every other cookie is kept as sent. Used so Server Components in the same request that refreshed a
 * session already see the new ID token.
 */
export function rewriteCookieHeader(header: string | null | undefined, changes: Record<string, string | null>): string {
  const written = new Set<string>();
  const kept: string[] = [];
  for (const part of (header ?? "").split(";")) {
    const piece = part.trim();
    const eq = piece.indexOf("=");
    if (eq < 1) continue;
    const name = piece.slice(0, eq).trim();
    if (!Object.prototype.hasOwnProperty.call(changes, name)) { kept.push(piece); continue; }
    const next = changes[name];
    if (next !== null && !written.has(name)) { kept.push(`${name}=${next}`); written.add(name); }
  }
  for (const name of Object.keys(changes)) {
    const value = changes[name];
    if (value !== null && !written.has(name)) kept.push(`${name}=${value}`);
  }
  return kept.join("; ");
}
