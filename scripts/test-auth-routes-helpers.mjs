// Shared fakes for scripts/test-auth-routes-*.mjs: requests, a recording Cognito client, limiters and a
// log capture. Nothing here talks to the network. (Contains no tests; node --test runs it as an empty file.)
import { CognitoError } from "../src/lib/auth/cognitoError.ts";
import { PROD_ENV, DEV_ENV, makeToken, keyResolver } from "./auth-test-helpers.mjs";
import { verifyIdToken } from "../src/lib/auth/verify.ts";

export { PROD_ENV, DEV_ENV, makeToken, keyResolver, CognitoError };

export const ORIGIN = "https://travalbee.com";
export const SUB = "11111111-2222-3333-4444-555555555555";

/** A JSON POST that passes the CSRF check unless `opts` break it. */
export function post(path, body, opts = {}) {
  const headers = { "content-type": "application/json", origin: ORIGIN, host: "travalbee.com", ...opts.headers };
  for (const [k, v] of Object.entries(headers)) if (v === null) delete headers[k];
  return new Request(`${ORIGIN}${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
}

export function get(pathAndQuery, opts = {}) {
  const headers = { host: "travalbee.com", ...opts.headers };
  for (const [k, v] of Object.entries(headers)) if (v === null) delete headers[k];
  return new Request(`${ORIGIN}${pathAndQuery}`, { method: "GET", headers });
}

export const json = async (res) => res.json();
export const setCookies = (res) => res.headers.getSetCookie();

/** Log capture: records every (name, fields) pair, with a helper to search the serialised text. */
export function logger() {
  const calls = [];
  const log = (name, fields) => calls.push({ name, fields });
  log.calls = calls;
  log.text = () => JSON.stringify(calls);
  return log;
}

/** Cognito fake: each method records its arguments; `fail` maps a method to an error to throw (or a function). */
export function fakeCognito(fail = {}) {
  const calls = [];
  const make = (name, result) => async (arg) => {
    calls.push({ name, arg });
    const f = fail[name];
    if (f) throw typeof f === "function" ? f(arg) : f;
    return result;
  };
  return {
    calls,
    signUp: make("signUp", { userConfirmed: false }),
    confirmSignUp: make("confirmSignUp"),
    resendConfirmationCode: make("resendConfirmationCode"),
    forgotPassword: make("forgotPassword"),
    confirmForgotPassword: make("confirmForgotPassword"),
    revokeToken: make("revokeToken"),
    signInWithPassword: make("signInWithPassword", { idToken: "set-by-test", accessToken: "access-token-secret", refreshToken: "refresh-token-secret", expiresIn: 3600 }),
  };
}

export const cognitoError = (code, cognitoType) => new CognitoError(code, { cognitoType });

/** A limiter that records its keys and answers `outcome`. */
export function limiter(outcome = { allowed: true, unavailable: false }) {
  const keys = [];
  const fn = async (key) => { keys.push(key); return typeof outcome === "function" ? outcome(key) : outcome; };
  fn.keys = keys;
  return fn;
}
export const HIT = { allowed: false, unavailable: false };
export const OUTAGE_CLOSED = { allowed: false, unavailable: true };
export const OUTAGE_OPEN = { allowed: true, unavailable: true };

export const noFetch = async () => { throw new Error("unexpected network call"); };

/** A fetch fake for Turnstile: records the request, answers `body` with `status`. */
export function turnstileFetch(body = { success: true }, status = 200) {
  const calls = [];
  const fn = async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }); };
  fn.calls = calls;
  return fn;
}

/** The real verifier against the test key, for tests that want genuine token checks. */
export const realVerify = (env = PROD_ENV) => (token) => verifyIdToken(token, { env, keyResolver, log: () => {} });

export function profileSpy() {
  const calls = [];
  const fn = async (sub) => { calls.push(sub); };
  fn.calls = calls;
  return fn;
}
