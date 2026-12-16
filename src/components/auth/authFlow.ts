// Pure, dependency-free logic behind the sign-in dialog: step state machine, error-code ->
// message map, password rule, returnTo builder, session probe and the typed API helper.
// No React, no `@/` imports, so `node --test` can load it directly (scripts/test-auth-ui-flow.mjs).
//
// Secrets: the password lives only in this state (in memory). It is cleared by every action that
// leaves the flow or no longer needs it, and it is never written to storage, URLs or logs.

// ─── Error codes and copy ─────────────────────────────────────────────────────

export type AuthErrorCode =
  | "BAD_REQUEST" | "INVALID_CREDENTIALS" | "USER_NOT_CONFIRMED" | "USER_EXISTS" | "INVALID_PASSWORD"
  | "CODE_MISMATCH" | "CODE_EXPIRED" | "RATE_LIMITED" | "ACCOUNT_USES_GOOGLE" | "CAPTCHA_FAILED"
  | "DISPOSABLE_EMAIL" | "UNAVAILABLE" | "CSRF" | "REAUTH_REQUIRED" | "VALIDATION" | "USERNAME_TAKEN";

const MESSAGES: Record<AuthErrorCode, string> = {
  BAD_REQUEST: "Something went wrong. Please check your details and try again.",
  INVALID_CREDENTIALS: "Incorrect email or password.",
  USER_NOT_CONFIRMED: "Check your email for a verification code.",
  USER_EXISTS: "An account with this email already exists. Try signing in.",
  INVALID_PASSWORD: "Use at least 10 characters with upper and lower case letters and a number.",
  CODE_MISMATCH: "That code is not correct. Please check it and try again.",
  CODE_EXPIRED: "That code has expired. Request a new one.",
  RATE_LIMITED: "Too many attempts. Please try again shortly.",
  ACCOUNT_USES_GOOGLE: "This email uses Google sign-in.",
  CAPTCHA_FAILED: "Verification failed. Please retry.",
  DISPOSABLE_EMAIL: "Please use a permanent email address.",
  UNAVAILABLE: "Service temporarily unavailable. Please try again.",
  CSRF: "Something went wrong. Please refresh the page and try again.",
  REAUTH_REQUIRED: "For your security, please sign in again, then retry.",
  VALIDATION: "Please check the highlighted fields.",
  USERNAME_TAKEN: "That username is taken. Please choose another.",
};

export function isAuthErrorCode(value: unknown): value is AuthErrorCode {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(MESSAGES, value);
}

/** Friendly copy for a contract code. Unknown codes get the generic message; server text is never used. */
export function messageForCode(code: unknown): string {
  return isAuthErrorCode(code) ? MESSAGES[code] : MESSAGES.BAD_REQUEST;
}

/** True when the dialog should offer "Sign in with Google again" (a full-page reauth round trip). */
export function needsGoogleReauth(code: unknown, provider: string | null | undefined): boolean {
  return code === "REAUTH_REQUIRED" && provider === "google";
}

/** Copy for the delete-account confirm dialog (differs from sign-in for two codes). */
export function deleteAccountMessage(code: unknown, provider: string | null | undefined): string {
  if (code === "REAUTH_REQUIRED") {
    return provider === "google"
      ? "For your security, please sign in with Google again to confirm this."
      : "For your security, please sign in again, then retry.";
  }
  if (code === "INVALID_CREDENTIALS") return "Incorrect password.";
  return messageForCode(code);
}

// ─── Small validators ─────────────────────────────────────────────────────────

export const PASSWORD_MIN_LENGTH = 10;
export const CODE_RESEND_COOLDOWN_MS = 30_000;

export type PasswordCheck = { length: boolean; upper: boolean; lower: boolean; digit: boolean; valid: boolean };

/** Mirrors the pool policy: 10+ characters with an upper case letter, a lower case letter and a digit. */
export function checkPassword(password: string): PasswordCheck {
  const length = password.length >= PASSWORD_MIN_LENGTH;
  const upper = /[A-Z]/.test(password);
  const lower = /[a-z]/.test(password);
  const digit = /[0-9]/.test(password);
  return { length, upper, lower, digit, valid: length && upper && lower && digit };
}

export function normalizeEmail(email: string): string {
  return email.trim();
}

export function isPlausibleEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizeEmail(email));
}

export function isCodeComplete(code: string): boolean {
  return /^\d{6}$/.test(code.trim());
}

/** Whole seconds left on a cooldown that ends at `until` (epoch ms); 0 when over. */
export function cooldownSeconds(until: number, now: number): number {
  return Math.max(0, Math.ceil((until - now) / 1000));
}

// ─── returnTo ─────────────────────────────────────────────────────────────────

const MAX_RETURN_TO_LENGTH = 2048;

/**
 * Same-origin relative path + query for the Google round trip. Never absolute (the server also
 * sanitises, this keeps the URL we build honest). `auth_error` is dropped so a failed attempt
 * does not make the next one return to an error URL.
 */
export function buildReturnTo(pathname: string, search = ""): string {
  if (typeof pathname !== "string" || pathname.length > MAX_RETURN_TO_LENGTH) return "/";
  if (pathname[0] !== "/" || pathname[1] === "/" || pathname[1] === "\\") return "/";
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1F\x7F\\]/.test(pathname)) return "/";
  let query = "";
  if (typeof search === "string" && search.startsWith("?")) {
    const params = new URLSearchParams(search);
    params.delete("auth_error");
    const rest = params.toString();
    if (rest) query = `?${rest}`;
  }
  const result = `${pathname}${query}`;
  return result.length > MAX_RETURN_TO_LENGTH ? pathname : result;
}

/** Same as buildReturnTo for a caller-supplied "/path?query" string (any #hash is dropped). */
export function normalizeReturnTo(value: string): string {
  if (typeof value !== "string") return "/";
  const noHash = value.split("#")[0];
  const q = noHash.indexOf("?");
  return q === -1 ? buildReturnTo(noHash) : buildReturnTo(noHash.slice(0, q), noHash.slice(q));
}

export const GOOGLE_FAILED_MESSAGE = "Google sign-in did not complete. Please try again.";

/** reauth: make Google ask for the password again (the server adds prompt=login and max_age=0). */
export function googleStartUrl(returnTo: string, opts: { reauth?: boolean } = {}): string {
  return `/api/auth/google/start?returnTo=${encodeURIComponent(returnTo)}${opts.reauth ? "&reauth=1" : ""}`;
}

/**
 * Where Tab should move to keep focus inside a dialog, or null to let the browser do it.
 * `activeIndex` is the focused item's index among the dialog's focusable items; -1 means the dialog panel itself.
 */
export function tabTrapTarget(count: number, activeIndex: number, shift: boolean): number | null {
  if (count === 0) return null;
  if (shift && activeIndex <= 0) return count - 1;
  if (!shift && activeIndex === count - 1) return 0;
  return null;
}

// ─── API helper ───────────────────────────────────────────────────────────────

export type ResponseLike = { ok: boolean; status: number; json(): Promise<unknown> };
export type FetchLike = (input: string, init?: Record<string, unknown>) => Promise<ResponseLike>;

export type AuthSuccess = { ok: true } & Record<string, unknown>;
/** `fields` comes with VALIDATION only; show its texts through serverFieldErrors (profileForm.ts). */
export type AuthFailure = { ok: false; code: AuthErrorCode; message: string; fields?: Record<string, unknown> };
export type AuthResult = AuthSuccess | AuthFailure;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function failure(code: AuthErrorCode): AuthFailure {
  return { ok: false, code, message: messageForCode(code) };
}

function codeFromStatus(status: number): AuthErrorCode {
  if (status === 429) return "RATE_LIMITED";
  if (status === 403) return "CSRF";
  if (status === 400) return "BAD_REQUEST";
  return "UNAVAILABLE";
}

/**
 * Send JSON (POST unless told otherwise) to an auth or account route. Never throws. A network failure, an unreadable body or a 5xx is
 * UNAVAILABLE. `message` is always our own copy for the code; whatever text the server sent is dropped.
 * No Origin header is set by hand: browsers send it.
 */
export async function authFetch(
  path: string,
  body: Record<string, unknown>,
  fetchImpl: FetchLike = (input, init) => fetch(input, init as RequestInit),
  method: "POST" | "PUT" = "POST",
): Promise<AuthResult> {
  let res: ResponseLike;
  try {
    res = await fetchImpl(path, {
      method,
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    return failure("UNAVAILABLE");
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.ok && isRecord(data) && data.ok === true) return { ...data, ok: true };
  if (isRecord(data) && data.ok === false && isAuthErrorCode(data.code)) {
    return isRecord(data.fields) ? { ...failure(data.code), fields: data.fields } : failure(data.code);
  }
  return failure(res.ok ? "UNAVAILABLE" : codeFromStatus(res.status));
}

// ─── Session probe ────────────────────────────────────────────────────────────

export type SessionInfo = { userId: string; email: string | null; provider: string | null };
export type SessionProbe = { ok: true; session: SessionInfo | null } | { ok: false };

export async function probeSession(fetchImpl: FetchLike = (input, init) => fetch(input, init as RequestInit)): Promise<SessionProbe> {
  try {
    const res = await fetchImpl("/api/auth/session", { method: "GET", credentials: "same-origin", cache: "no-store" });
    if (!res.ok) return { ok: false };
    const data = await res.json();
    if (!isRecord(data)) return { ok: false };
    if (data.userId === null) return { ok: true, session: null };
    if (typeof data.userId === "string" && data.userId.length > 0) {
      return {
        ok: true,
        session: {
          userId: data.userId,
          email: typeof data.email === "string" ? data.email : null,
          provider: typeof data.provider === "string" ? data.provider : null,
        },
      };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/** One retry after a failed probe; `{ ok: false }` means "treat as signed out". */
export async function probeSessionWithRetry(
  fetchImpl?: FetchLike,
  retryDelayMs = 0,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<SessionProbe> {
  const first = await probeSession(fetchImpl);
  if (first.ok) return first;
  if (retryDelayMs > 0) await sleep(retryDelayMs);
  return probeSession(fetchImpl);
}

// ─── Dialog state machine ─────────────────────────────────────────────────────

export type AuthStep = "choose" | "sign-in" | "sign-up" | "code" | "forgot" | "reset" | "done";

export type FlowState = {
  step: AuthStep;
  email: string;
  password: string;
  code: string;
  newPassword: string;
  error: string | null;
  notice: string | null;
  busy: boolean;
};

export type FlowAction =
  | { type: "FIELD"; field: "email" | "password" | "code" | "newPassword"; value: string }
  | { type: "GO"; step: AuthStep; notice?: string | null; error?: string | null }
  | { type: "SUBMIT" }
  | { type: "FAIL"; code: AuthErrorCode }
  | { type: "SIGN_UP_OK" }
  | { type: "CONFIRM_OK" }
  | { type: "RESEND_OK" }
  | { type: "FORGOT_OK" }
  | { type: "RESET_OK" }
  | { type: "SIGNED_IN" }
  | { type: "CLOSE" };

export const NOTICES = {
  codeSent: "We have sent a 6-digit code to your email.",
  codeResent: "A new code is on its way.",
  verifyEmail: "Check your email for a verification code.",
  resetSent: "If an account exists, a code is on its way.",
  passwordUpdated: "Password updated. Please sign in.",
  verifiedSignIn: "Your email is verified. Please sign in.",
} as const;

export function initialFlowState(init: { step?: AuthStep; email?: string; notice?: string | null; error?: string | null } = {}): FlowState {
  return {
    step: init.step ?? "choose",
    email: init.email ?? "",
    password: "",
    code: "",
    newPassword: "",
    error: init.error ?? null,
    notice: init.notice ?? null,
    busy: false,
  };
}

export function flowReducer(state: FlowState, action: FlowAction): FlowState {
  switch (action.type) {
    case "FIELD":
      return { ...state, [action.field]: action.value, error: null };
    case "GO":
      // The password only travels with the user into the code step (sign-in follows confirmation);
      // every other move drops it, as do the one-time code and the new password.
      return {
        ...state,
        step: action.step,
        password: action.step === "code" ? state.password : "",
        code: "",
        newPassword: "",
        error: action.error ?? null,
        notice: action.notice ?? null,
        busy: false,
      };
    case "SUBMIT":
      return { ...state, busy: true, error: null, notice: null };
    case "FAIL":
      if (action.code === "USER_NOT_CONFIRMED" && (state.step === "sign-in" || state.step === "sign-up")) {
        return { ...state, step: "code", code: "", busy: false, error: null, notice: NOTICES.verifyEmail };
      }
      return { ...state, busy: false, error: messageForCode(action.code), notice: null };
    case "SIGN_UP_OK":
      return { ...state, step: "code", code: "", busy: false, error: null, notice: NOTICES.codeSent };
    case "CONFIRM_OK":
      // Stays busy: the caller signs in straight away with the password still held here.
      return { ...state, busy: true, error: null, notice: null };
    case "RESEND_OK":
      return { ...state, busy: false, error: null, notice: NOTICES.codeResent };
    case "FORGOT_OK":
      return { ...state, step: "reset", code: "", newPassword: "", busy: false, error: null, notice: NOTICES.resetSent };
    case "RESET_OK":
      return { ...state, step: "sign-in", password: "", code: "", newPassword: "", busy: false, error: null, notice: NOTICES.passwordUpdated };
    case "SIGNED_IN":
      return { ...state, step: "done", password: "", code: "", newPassword: "", busy: false, error: null, notice: null };
    case "CLOSE":
      return initialFlowState();
  }
}
