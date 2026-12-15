// OAuth state + PKCE material and the tb-oauth cookie payload. Web Crypto only (Edge-safe).
import { bytesToBase64 } from "./secretHash.ts";
import { sanitizeReturnTo } from "./csrf.ts";

export type OAuthCookiePayload = {
  state: string;
  /** PKCE code_verifier. */
  verifier: string;
  returnTo: string;
  /** True once the "Already found an entry for username" restart has been used (one retry only). */
  retried: boolean;
};

export function base64UrlEncode(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export function randomBase64Url(byteLength = 32): string {
  return base64UrlEncode(crypto.getRandomValues(new Uint8Array(byteLength)));
}

/** PKCE S256: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

/** Fresh state and verifier (43 characters each), plus the S256 challenge to send to authorize. */
export async function createOAuthState(returnTo: string | null | undefined): Promise<{ payload: OAuthCookiePayload; codeChallenge: string }> {
  const verifier = randomBase64Url(32);
  return {
    payload: { state: randomBase64Url(32), verifier, returnTo: sanitizeReturnTo(returnTo), retried: false },
    codeChallenge: await pkceChallenge(verifier),
  };
}

/** Cookie-safe (base64url JSON) value for the tb-oauth cookie. */
export function serializeOAuthPayload(payload: OAuthCookiePayload): string {
  return base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
}

/** Parses and re-validates the cookie value; null when absent, malformed or shaped wrongly. returnTo is re-sanitised. */
export function parseOAuthPayload(value: string | null | undefined): OAuthCookiePayload | null {
  if (!value || value.length > 2048) return null;
  try {
    const data = JSON.parse(new TextDecoder().decode(base64UrlDecode(value))) as Record<string, unknown>;
    if (typeof data.state !== "string" || typeof data.verifier !== "string" || !data.state || !data.verifier) return null;
    return {
      state: data.state,
      verifier: data.verifier,
      returnTo: sanitizeReturnTo(typeof data.returnTo === "string" ? data.returnTo : "/"),
      retried: data.retried === true,
    };
  } catch {
    return null;
  }
}

/** Constant-time comparison of the callback's `state` with the cookie's. */
export function stateMatches(expected: string, received: string | null | undefined): boolean {
  if (!received || expected.length !== received.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ received.charCodeAt(i);
  return diff === 0;
}
