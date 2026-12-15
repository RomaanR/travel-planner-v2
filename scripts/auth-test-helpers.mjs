// Shared fixtures for scripts/test-auth-*.mjs: a throwaway RSA key, a token factory and a fake env.
// Nothing here talks to the network. (Contains no tests; node --test runs it as an empty file.)
import { generateKeyPair, SignJWT } from "jose";

export const REGION = "us-east-2";
export const POOL = "us-east-2_TESTPOOL";
export const CLIENT_ID = "testclientid123";
export const CLIENT_SECRET = "testclientsecret456";
export const ISS = `https://cognito-idp.${REGION}.amazonaws.com/${POOL}`;

export const PROD_ENV = {
  NODE_ENV: "production",
  COGNITO_REGION: REGION,
  COGNITO_USER_POOL_ID: POOL,
  COGNITO_CLIENT_ID: CLIENT_ID,
  COGNITO_CLIENT_SECRET: CLIENT_SECRET,
  COGNITO_DOMAIN: "auth.example.test",
  AUTH_ALLOWED_HOSTS: "travalbee.com,staging.travalbee.com",
};
export const DEV_ENV = { ...PROD_ENV, NODE_ENV: "development" };

export const keys = await generateKeyPair("RS256");
export const otherKeys = await generateKeyPair("RS256");
/** Key resolver that answers like a JWKS holding only `keys.publicKey`. */
export const keyResolver = async () => keys.publicKey;

const nowS = () => Math.floor(Date.now() / 1000);
const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");

/** A signed ID token. `omit` drops claims; `overrides` replaces them (null removes). */
export async function makeToken({ claims = {}, omit = [], key = keys.privateKey, alg = "RS256", iss = ISS, aud = CLIENT_ID, expIn = 3600, sub = "11111111-2222-3333-4444-555555555555" } = {}) {
  const payload = { token_use: "id", email: "ada@example.com", email_verified: true, "cognito:username": sub, ...claims };
  for (const k of omit) delete payload[k];
  let jwt = new SignJWT(payload).setProtectedHeader({ alg, kid: "k1" }).setIssuedAt(nowS() - 10);
  if (!omit.includes("sub")) jwt = jwt.setSubject(sub);
  if (!omit.includes("iss")) jwt = jwt.setIssuer(iss);
  if (!omit.includes("aud")) jwt = jwt.setAudience(aud);
  if (!omit.includes("exp")) jwt = jwt.setExpirationTime(nowS() + expIn);
  return jwt.sign(key);
}

/** An unsigned token claiming alg "none". */
export function noneToken(sub = "attacker") {
  return `${b64url({ alg: "none", typ: "JWT" })}.${b64url({ sub, iss: ISS, aud: CLIENT_ID, token_use: "id", exp: nowS() + 3600 })}.`;
}

/** Flips the payload so the signature no longer matches. */
export function tamper(token) {
  const [h, p, s] = token.split(".");
  const payload = JSON.parse(Buffer.from(p, "base64url").toString());
  payload.sub = "99999999-9999-9999-9999-999999999999";
  return `${h}.${b64url(payload)}.${s}`;
}

export const silent = () => {
  const calls = [];
  const log = (name, fields) => calls.push({ name, fields });
  log.calls = calls;
  return log;
};
