// fetch-based wrappers over the Cognito user pool JSON 1.1 API. No AWS SDK, so it is Edge-safe.
// The app client is confidential: every call carries SECRET_HASH (or ClientSecret for RevokeToken),
// which only our server can compute. fetch is injectable for tests.
//
// Errors are CognitoError (see cognitoError.ts): fixed safe messages, never passwords, codes or tokens.
import { cognitoApiUrl, readCognitoConfig } from "./config.ts";
import type { AuthEnv, CognitoConfig } from "./config.ts";
import { CognitoError, mapCognitoError } from "./cognitoError.ts";
import { computeSecretHash } from "./secretHash.ts";

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type CognitoClientOptions = {
  /** Defaults to readCognitoConfig(env) at call time. */
  config?: CognitoConfig;
  env?: AuthEnv;
  fetch?: FetchLike;
  /** Per-request timeout. Default 8 s; the Edge refresh in middleware uses a shorter one. */
  timeoutMs?: number;
};

export type AuthTokens = { idToken: string; accessToken: string; refreshToken: string; expiresIn: number };
/** REFRESH_TOKEN_AUTH normally returns no new refresh token (no rotation); if one is present it must replace the old one. */
export type RefreshedTokens = { idToken: string; accessToken: string; expiresIn: number; refreshToken?: string };

const TARGET_PREFIX = "AWSCognitoIdentityProviderService.";
const DEFAULT_TIMEOUT_MS = 8000;

export function createCognitoClient(opts: CognitoClientOptions = {}) {
  const config = () => opts.config ?? readCognitoConfig(opts.env);
  const doFetch: FetchLike = (input, init) => (opts.fetch ?? globalThis.fetch)(input, init);

  async function call(operation: string, body: Record<string, unknown>, cfg: CognitoConfig): Promise<Record<string, unknown>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    let response: Response;
    let text: string;
    try {
      response = await doFetch(cognitoApiUrl(cfg.region), {
        method: "POST",
        headers: { "Content-Type": "application/x-amz-json-1.1", "X-Amz-Target": TARGET_PREFIX + operation },
        body: JSON.stringify(body),
        cache: "no-store",
        signal: controller.signal,
      });
      // The timer covers the body too: a response that stalls after its headers must not hang the caller.
      text = await response.text();
    } catch {
      throw new CognitoError("UNAVAILABLE");
    } finally {
      clearTimeout(timer);
    }
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      // not JSON: fall through to the status handling below
    }
    if (!response.ok) throw mapCognitoError(response.status, json);
    if (!json || typeof json !== "object") throw new CognitoError("UNAVAILABLE", { httpStatus: response.status });
    return json as Record<string, unknown>;
  }

  /** Common fields for calls made on behalf of a user. */
  async function userCall(operation: string, username: string, fields: Record<string, unknown>) {
    const cfg = config();
    const SecretHash = await computeSecretHash(username, cfg.clientId, cfg.clientSecret);
    return call(operation, { ClientId: cfg.clientId, SecretHash, ...fields }, cfg);
  }

  function authResult(json: Record<string, unknown>, needRefreshToken: boolean) {
    const r = json.AuthenticationResult as Record<string, unknown> | undefined;
    const idToken = r?.IdToken;
    const accessToken = r?.AccessToken;
    const refreshToken = r?.RefreshToken;
    if (typeof idToken !== "string" || typeof accessToken !== "string" || (needRefreshToken && typeof refreshToken !== "string")) {
      // e.g. a challenge such as NEW_PASSWORD_REQUIRED, which this app never uses
      throw new CognitoError("UNKNOWN");
    }
    const expiresIn = typeof r?.ExpiresIn === "number" ? r.ExpiresIn : 3600;
    return { idToken, accessToken, refreshToken: refreshToken as string | undefined, expiresIn };
  }

  return {
    async signUp(p: { email: string; password: string }): Promise<{ userConfirmed: boolean }> {
      const email = p.email.trim();
      const json = await userCall("SignUp", email, {
        Username: email,
        Password: p.password,
        UserAttributes: [{ Name: "email", Value: email }],
      });
      return { userConfirmed: json.UserConfirmed === true };
    },

    async confirmSignUp(p: { email: string; code: string }): Promise<void> {
      const email = p.email.trim();
      await userCall("ConfirmSignUp", email, { Username: email, ConfirmationCode: p.code.trim() });
    },

    async resendConfirmationCode(p: { email: string }): Promise<void> {
      const email = p.email.trim();
      await userCall("ResendConfirmationCode", email, { Username: email });
    },

    /** Email + password sign-in (USER_PASSWORD_AUTH, over TLS, server to Cognito). */
    async signInWithPassword(p: { email: string; password: string }): Promise<AuthTokens> {
      const email = p.email.trim();
      const cfg = config();
      const SecretHash = await computeSecretHash(email, cfg.clientId, cfg.clientSecret);
      const json = await call(
        "InitiateAuth",
        {
          AuthFlow: "USER_PASSWORD_AUTH",
          ClientId: cfg.clientId,
          AuthParameters: { USERNAME: email, PASSWORD: p.password, SECRET_HASH: SecretHash },
        },
        cfg,
      );
      const r = authResult(json, true);
      return { idToken: r.idToken, accessToken: r.accessToken, refreshToken: r.refreshToken as string, expiresIn: r.expiresIn };
    },

    /**
     * New ID and access tokens from a refresh token. `username` is the `cognito:username` claim of the
     * (expired) ID token: SECRET_HASH is computed over it.
     */
    async refreshTokens(p: { username: string; refreshToken: string }): Promise<RefreshedTokens> {
      const cfg = config();
      const SecretHash = await computeSecretHash(p.username, cfg.clientId, cfg.clientSecret);
      const json = await call(
        "InitiateAuth",
        {
          AuthFlow: "REFRESH_TOKEN_AUTH",
          ClientId: cfg.clientId,
          AuthParameters: { REFRESH_TOKEN: p.refreshToken, SECRET_HASH: SecretHash },
        },
        cfg,
      );
      const r = authResult(json, false);
      return { idToken: r.idToken, accessToken: r.accessToken, expiresIn: r.expiresIn, ...(r.refreshToken ? { refreshToken: r.refreshToken } : {}) };
    },

    async forgotPassword(p: { email: string }): Promise<void> {
      const email = p.email.trim();
      await userCall("ForgotPassword", email, { Username: email });
    },

    async confirmForgotPassword(p: { email: string; code: string; newPassword: string }): Promise<void> {
      const email = p.email.trim();
      await userCall("ConfirmForgotPassword", email, {
        Username: email,
        ConfirmationCode: p.code.trim(),
        Password: p.newPassword,
      });
    },

    /** Changes a signed-in user's password. The access token is the proof, so no SECRET_HASH is sent. */
    async changePassword(p: { accessToken: string; previousPassword: string; proposedPassword: string }): Promise<void> {
      await call(
        "ChangePassword",
        { AccessToken: p.accessToken, PreviousPassword: p.previousPassword, ProposedPassword: p.proposedPassword },
        config(),
      );
    },

    /** Revokes a refresh token (and the access tokens issued from it). Authenticates with the client secret. */
    async revokeToken(p: { refreshToken: string }): Promise<void> {
      const cfg = config();
      await call("RevokeToken", { Token: p.refreshToken, ClientId: cfg.clientId, ClientSecret: cfg.clientSecret }, cfg);
    },
  };
}

export type CognitoClient = ReturnType<typeof createCognitoClient>;
