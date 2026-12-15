// ID-token verification with jose (Web Crypto, Edge-safe). Fails closed: every problem, including an
// unreachable JWKS endpoint, means "not signed in", never an exception. Nothing from the token is logged.
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import type { JWTPayload, JWTVerifyGetKey } from "jose";
import { issuerUrl, readCognitoConfig } from "./config.ts";
import type { AuthEnv } from "./config.ts";
import { authWarn } from "./log.ts";
import type { AuthLogger } from "./log.ts";

export type IdClaims = JWTPayload & {
  sub: string;
  token_use: "id";
  email?: string;
  email_verified?: boolean | string;
  /** Seconds since epoch of the interactive sign-in (iat, from JWTPayload, is when this token was issued). */
  auth_time?: number;
  "cognito:username"?: string;
  /** Present on federated (Google) sign-ins. */
  identities?: unknown;
};

export type VerifyOptions = {
  /** Test seam: replaces the remote JWKS lookup. */
  keyResolver?: JWTVerifyGetKey;
  env?: AuthEnv;
  now?: Date;
  log?: AuthLogger;
};

/**
 * expired:     the signature, issuer, audience and token_use were all fine and only exp has passed. The caller
 *              may refresh; `username` is the `cognito:username` of that signature-verified payload, the
 *              input for SECRET_HASH (null if the claim is absent)
 * invalid:     anything else wrong with the token (never refreshed)
 * unavailable: we could not check (config missing or JWKS unreachable); do not treat the session as dead
 */
export type VerifyResult =
  | { ok: true; claims: IdClaims }
  | { ok: false; reason: "expired"; username: string | null }
  | { ok: false; reason: "invalid" }
  | { ok: false; reason: "unavailable" };

// One key set per issuer, kept for the life of the process (jose caches the keys and refetches on an unknown kid).
const keySets = new Map<string, JWTVerifyGetKey>();

function remoteKeys(issuer: string): JWTVerifyGetKey {
  let keys = keySets.get(issuer);
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`${issuer}/.well-known/jwks.json`), { timeoutDuration: 3000 });
    keySets.set(issuer, keys);
  }
  return keys;
}

export async function verifyIdTokenDetailed(token: string | null | undefined, opts: VerifyOptions = {}): Promise<VerifyResult> {
  const log = opts.log ?? authWarn;
  if (!token) return { ok: false, reason: "invalid" };

  let issuer: string;
  let clientId: string;
  try {
    const config = readCognitoConfig(opts.env);
    issuer = issuerUrl(config.region, config.userPoolId);
    clientId = config.clientId;
  } catch {
    log("auth_verify_unavailable", { cause: "not_configured" });
    return { ok: false, reason: "unavailable" };
  }

  const resolver = opts.keyResolver ?? remoteKeys(issuer);
  let keyLookupFailed = false;
  const keys: JWTVerifyGetKey = async (header, input) => {
    try {
      return await resolver(header, input);
    } catch (err) {
      // An unknown kid means a bad token; anything else (network, timeout, bad JWKS) means we could not check.
      if (!(err instanceof errors.JWKSNoMatchingKey || err instanceof errors.JWKSMultipleMatchingKeys)) keyLookupFailed = true;
      throw err;
    }
  };

  try {
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"],
      issuer,
      audience: clientId,
      requiredClaims: ["sub", "exp", "iss", "aud", "token_use"],
      currentDate: opts.now,
    });
    if (payload.token_use !== "id" || typeof payload.sub !== "string" || !payload.sub) {
      log("auth_verify_rejected", { cause: "claims" });
      return { ok: false, reason: "invalid" };
    }
    return { ok: true, claims: payload as IdClaims };
  } catch (err) {
    if (keyLookupFailed) {
      log("auth_verify_unavailable", { cause: "jwks", error: err instanceof Error ? err.name : "unknown" });
      return { ok: false, reason: "unavailable" };
    }
    if (err instanceof errors.JWTExpired) {
      // jose only throws this after the signature and the other claims checked out, so the payload is trustworthy
      // (but it is still an expired token: it proves who it was, not that they are signed in).
      const payload = err.payload;
      if (payload.token_use !== "id" || typeof payload.sub !== "string" || !payload.sub) return { ok: false, reason: "invalid" };
      const name = payload["cognito:username"];
      return { ok: false, reason: "expired", username: typeof name === "string" && name.length > 0 && name.length <= 128 ? name : null };
    }
    log("auth_verify_rejected", { cause: err instanceof errors.JOSEError ? err.code : "unknown" });
    return { ok: false, reason: "invalid" };
  }
}

/** The verified claims, or null for any failure. */
export async function verifyIdToken(token: string | null | undefined, opts: VerifyOptions = {}): Promise<IdClaims | null> {
  const result = await verifyIdTokenDetailed(token, opts);
  return result.ok ? result.claims : null;
}
