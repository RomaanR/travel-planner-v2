// Google sign-in through the Cognito domain: authorize URL (code flow + PKCE S256) and the
// server-side code exchange. Edge-safe, fetch injectable. Cognito's managed login is never shown
// because identity_provider=Google is always passed.
import { readCognitoConfig } from "./config.ts";
import type { AuthEnv, CognitoConfig } from "./config.ts";
import { CognitoError } from "./cognitoError.ts";
import type { AuthTokens, FetchLike } from "./cognitoClient.ts";

export type OAuthOptions = { config?: CognitoConfig; env?: AuthEnv; fetch?: FetchLike; timeoutMs?: number };

export function buildAuthorizeUrl(
  /** reauth: force Google to ask for the password again (prompt=login, max_age=0), for sensitive actions such as deleting the account. */
  p: { redirectUri: string; state: string; codeChallenge: string; reauth?: boolean },
  opts: Pick<OAuthOptions, "config" | "env"> = {},
): string {
  const cfg = opts.config ?? readCognitoConfig(opts.env);
  const query = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    scope: "openid email profile",
    redirect_uri: p.redirectUri,
    identity_provider: "Google",
    state: p.state,
    code_challenge: p.codeChallenge,
    code_challenge_method: "S256",
  });
  if (p.reauth) {
    query.set("prompt", "login");
    query.set("max_age", "0");
  }
  return `https://${cfg.domain}/oauth2/authorize?${query.toString()}`;
}

/**
 * Cognito reports this on the callback (error_description) the first time a freshly linked
 * Google identity signs in. The caller restarts the authorize flow once.
 */
export function isLinkRetryError(errorDescription: string | null | undefined): boolean {
  return !!errorDescription && /already found an entry for username/i.test(errorDescription);
}

export async function exchangeCodeForTokens(
  p: { code: string; codeVerifier: string; redirectUri: string },
  opts: OAuthOptions = {},
): Promise<AuthTokens> {
  const cfg = opts.config ?? readCognitoConfig(opts.env);
  const doFetch: FetchLike = (input, init) => (opts.fetch ?? globalThis.fetch)(input, init);
  const basic = btoa(`${cfg.clientId}:${cfg.clientSecret}`);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 8000);
  let response: Response;
  let json: Record<string, unknown> = {};
  try {
    response = await doFetch(`https://${cfg.domain}/oauth2/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${basic}` },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: cfg.clientId,
        code: p.code,
        redirect_uri: p.redirectUri,
        code_verifier: p.codeVerifier,
      }).toString(),
      cache: "no-store",
      signal: controller.signal,
    });
    // The timer covers the body too: a response that stalls after its headers must not hang the caller.
    const text = await response.text();
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // not JSON: handled by the status checks below
    }
  } catch {
    throw new CognitoError("UNAVAILABLE");
  } finally {
    clearTimeout(timer);
  }
  const idToken = json.id_token;
  const accessToken = json.access_token;
  const refreshToken = json.refresh_token;
  if (!response.ok || typeof idToken !== "string" || typeof accessToken !== "string" || typeof refreshToken !== "string") {
    // `error` is an OAuth error name such as invalid_grant; the description is dropped.
    const oauthError = typeof json.error === "string" ? json.error.slice(0, 40) : undefined;
    throw new CognitoError(response.status >= 500 ? "UNAVAILABLE" : "OAUTH_FAILED", { cognitoType: oauthError, httpStatus: response.status });
  }
  return { idToken, accessToken, refreshToken, expiresIn: typeof json.expires_in === "number" ? json.expires_in : 3600 };
}
