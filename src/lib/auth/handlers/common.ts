// Shared plumbing for the /api/auth/* handlers: the response contract, the POST guard (CSRF, size cap,
// JSON + Zod parsing), limiter outcomes and Cognito error mapping. No module-level state and no
// aliased imports, so scripts/test-auth-routes-*.mjs can load it directly. Edge-safe except where a
// handler's deps say otherwise.
//
// Response contract: { ok: true, ... } or { ok: false, code, message }. Messages are fixed neutral
// sentences: they never echo Cognito, the request, or whether an account exists. Brand rule: no "AI".
import { z } from "zod";
import { CognitoError } from "../cognitoError.ts";
import type { CognitoErrorCode } from "../cognitoError.ts";
import { assertSameOriginJson, CsrfError } from "../csrf.ts";
import type { AuthEnv } from "../config.ts";
import type { AuthLogger } from "../log.ts";
import { readBodyLimited } from "../../readBody.ts";
import type { TurnstileResult } from "../../turnstile.ts";

export type AuthFailureCode =
  | "BAD_REQUEST"
  | "INVALID_CREDENTIALS"
  | "USER_NOT_CONFIRMED"
  | "USER_EXISTS"
  | "INVALID_PASSWORD"
  | "CODE_MISMATCH"
  | "CODE_EXPIRED"
  | "RATE_LIMITED"
  | "ACCOUNT_USES_GOOGLE"
  | "CAPTCHA_FAILED"
  | "DISPOSABLE_EMAIL"
  | "UNAVAILABLE"
  | "CSRF"
  | "REAUTH_REQUIRED"
  | "USERNAME_TAKEN";

const STATUS: Record<AuthFailureCode, number> = {
  BAD_REQUEST: 400,
  INVALID_CREDENTIALS: 401,
  USER_NOT_CONFIRMED: 401,
  USER_EXISTS: 409,
  INVALID_PASSWORD: 400,
  CODE_MISMATCH: 400,
  CODE_EXPIRED: 400,
  RATE_LIMITED: 429,
  ACCOUNT_USES_GOOGLE: 409,
  CAPTCHA_FAILED: 403,
  DISPOSABLE_EMAIL: 400,
  UNAVAILABLE: 503,
  CSRF: 403,
  REAUTH_REQUIRED: 401,
  USERNAME_TAKEN: 409,
};

const MESSAGES: Record<AuthFailureCode, string> = {
  BAD_REQUEST: "That request could not be completed.",
  INVALID_CREDENTIALS: "Incorrect email or password.",
  USER_NOT_CONFIRMED: "Please verify your email to continue.",
  USER_EXISTS: "An account with this email already exists.",
  INVALID_PASSWORD: "Use at least 10 characters, with upper case, lower case and a number.",
  CODE_MISMATCH: "That code is not correct.",
  CODE_EXPIRED: "That code has expired. Request a new one.",
  RATE_LIMITED: "Too many attempts. Please try again later.",
  ACCOUNT_USES_GOOGLE: "This email uses Google sign-in.",
  CAPTCHA_FAILED: "We could not verify that you are human. Please try again.",
  DISPOSABLE_EMAIL: "Please use a permanent email address.",
  UNAVAILABLE: "Sign-in is temporarily unavailable. Please try again shortly.",
  CSRF: "That request could not be completed.",
  REAUTH_REQUIRED: "Please sign in again to confirm this request.",
  USERNAME_TAKEN: "That username is taken. Please choose another.",
};

export type BaseDeps = { env: AuthEnv; log: AuthLogger };

type ResponseInit_ = { status?: number; cookies?: string[]; headers?: Record<string, string> };

export function authJson(body: unknown, init: ResponseInit_ = {}): Response {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store, private", ...init.headers });
  for (const cookie of init.cookies ?? []) headers.append("Set-Cookie", cookie);
  return new Response(JSON.stringify(body), { status: init.status ?? 200, headers });
}

export function authOk(extra: Record<string, unknown> = {}, init: Omit<ResponseInit_, "status"> = {}): Response {
  return authJson({ ok: true, ...extra }, init);
}

export function authFailure(code: AuthFailureCode, init: Omit<ResponseInit_, "status"> & { retryAfterS?: number } = {}): Response {
  const headers = { ...init.headers, ...(init.retryAfterS ? { "Retry-After": String(init.retryAfterS) } : {}) };
  return authJson({ ok: false, code, message: MESSAGES[code] }, { status: STATUS[code], cookies: init.cookies, headers });
}

/** A redirect. `location` is a same-origin relative path or an https authorize URL. */
export function authRedirect(location: string, cookies: string[] = []): Response {
  const headers = new Headers({ Location: location, "Cache-Control": "no-store, private" });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

// ─── Request parsing ──────────────────────────────────────────────────────────

export const MAX_BODY_BYTES = 4 * 1024;

/** Trimmed, lower-cased, then validated: the form every route and limiter sees. */
export const emailField = z
  .string()
  .max(254)
  .transform((s) => s.trim().toLowerCase())
  .pipe(z.string().max(254).email());
export const newPasswordField = z.string().min(10).max(128);
export const codeField = z.string().trim().regex(/^\d{6}$/);
export const turnstileField = z.string().max(2048).optional();

export type ParsedBody<S extends z.ZodType> = { ok: true; data: z.infer<S> } | { ok: false; response: Response };

/** CSRF check, 4 KB body cap, JSON parse and Zod validation. Never throws for a bad request. */
export async function parsePost<S extends z.ZodType>(request: Request, env: AuthEnv, schema: S): Promise<ParsedBody<S>> {
  try {
    assertSameOriginJson(request, env);
  } catch (err) {
    if (err instanceof CsrfError) return { ok: false, response: authFailure("CSRF") };
    throw err;
  }
  const text = await readBodyLimited(request, MAX_BODY_BYTES);
  if (text === null) return { ok: false, response: authFailure("BAD_REQUEST") };
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim() === "" ? "{}" : text);
  } catch {
    return { ok: false, response: authFailure("BAD_REQUEST") };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return { ok: false, response: authFailure("BAD_REQUEST") };
  return { ok: true, data: parsed.data };
}

// ─── Limiters ─────────────────────────────────────────────────────────────────

export type LimitOutcome = { allowed: boolean; unavailable: boolean };
export type Limiter = (key: string) => Promise<LimitOutcome>;

/**
 * null when the request may continue. A real limit hit is 429 (with Retry-After); an outage that the
 * limiter's own mode turned into "not allowed" is 503. Open limiters only ever block on a real hit.
 */
export function limitFailure(outcome: LimitOutcome, retryAfterS: number): Response | null {
  if (outcome.allowed) return null;
  return outcome.unavailable ? authFailure("UNAVAILABLE") : authFailure("RATE_LIMITED", { retryAfterS });
}

export const RETRY_AFTER_SHORT_S = 900;
export const RETRY_AFTER_LONG_S = 3600;

/** null when the Turnstile check passed (or was skipped outside production). */
export function turnstileFailure(result: TurnstileResult): Response | null {
  if (result.ok) return null;
  return result.reason === "unavailable" ? authFailure("UNAVAILABLE") : authFailure("CAPTCHA_FAILED");
}

// ─── Cognito errors ───────────────────────────────────────────────────────────

const FROM_COGNITO: Record<CognitoErrorCode, AuthFailureCode> = {
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  USER_NOT_CONFIRMED: "USER_NOT_CONFIRMED",
  USER_EXISTS: "USER_EXISTS",
  INVALID_PASSWORD: "INVALID_PASSWORD",
  CODE_MISMATCH: "CODE_MISMATCH",
  CODE_EXPIRED: "CODE_EXPIRED",
  RATE_LIMITED: "RATE_LIMITED",
  ACCOUNT_USES_GOOGLE: "ACCOUNT_USES_GOOGLE",
  DELIVERY_FAILED: "UNAVAILABLE",
  INVALID_REQUEST: "BAD_REQUEST",
  UNAVAILABLE: "UNAVAILABLE",
  OAUTH_FAILED: "UNAVAILABLE",
  OAUTH_LINK_RETRY: "UNAVAILABLE",
  UNKNOWN: "UNAVAILABLE",
};

/** Safe fields for a log line about a failed Cognito call: the error code and Cognito's exception name, nothing else. */
export function errorCause(err: unknown): Record<string, unknown> {
  if (err instanceof CognitoError) return { cause: err.code, cognitoType: err.cognitoType };
  return { cause: err instanceof Error ? err.name : "unknown" };
}

/**
 * Response for a failed Cognito call. `remap` rewrites specific codes first: routes that take a code
 * from the user turn "unknown user" into CODE_MISMATCH so a wrong address and a wrong code look alike.
 */
export function cognitoFailure(
  err: unknown,
  log: AuthLogger,
  event: string,
  remap: Partial<Record<CognitoErrorCode, AuthFailureCode>> = {},
): Response {
  if (!(err instanceof CognitoError)) {
    // Config errors and the like: never echo them, do say they happened.
    log(event, errorCause(err));
    return authFailure("UNAVAILABLE");
  }
  const code = remap[err.code] ?? FROM_COGNITO[err.code];
  if (code === "UNAVAILABLE") log(event, errorCause(err));
  return authFailure(code, code === "RATE_LIMITED" ? { retryAfterS: RETRY_AFTER_SHORT_S } : {});
}

export function isCognitoError(err: unknown): err is CognitoError {
  return err instanceof CognitoError;
}

/** The public shape of a session, from verified ID-token claims. */
export function publicUser(claims: { sub: string; email?: unknown; identities?: unknown }): { userId: string; email: string; provider: "password" | "google" } {
  return {
    userId: claims.sub,
    email: typeof claims.email === "string" ? claims.email : "",
    // Federated (Google) ID tokens carry an `identities` claim; native users do not.
    provider: claims.identities ? "google" : "password",
  };
}
