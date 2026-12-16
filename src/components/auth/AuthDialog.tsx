"use client";

import { useCallback, useEffect, useId, useReducer, useRef, useState } from "react";
import type { FormEvent, InputHTMLAttributes, KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { Check, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { afterPress } from "@/components/account/afterPress";
import { ContactFields, MarketingField, NameFields, TermsField, TextField, focusField, useProfileForm } from "@/components/account/ProfileFields";
import { PROFILE_FIELD_ORDER, emptyDraft, firstInvalid } from "@/components/account/profileForm";
import { saveSignupDetails } from "@/components/account/signupDraft";
import type { SignupDraft } from "@/components/account/signupDraft";
import Turnstile, { TURNSTILE_SITE_KEY } from "./Turnstile";
import type { TurnstileHandle } from "./Turnstile";
import {
  CODE_RESEND_COOLDOWN_MS,
  NOTICES,
  authFetch,
  checkPassword,
  cooldownSeconds,
  flowReducer,
  googleStartUrl,
  initialFlowState,
  isCodeComplete,
  isPlausibleEmail,
  messageForCode,
  normalizeEmail,
} from "./authFlow";
import type { AuthErrorCode, AuthStep } from "./authFlow";

// ── Props ─────────────────────────────────────────────────────────────────────

type Props = {
  /** Same-origin relative path the Google round trip returns to. */
  returnTo: string;
  initialStep?: AuthStep;
  /** Shown above the form on open (for example after a failed Google attempt). */
  initialError?: string | null;
  onClose: () => void;
  /** Called after a successful sign-in; the host refreshes auth state and closes the dialog. */
  onSignedIn: () => void | Promise<void>;
};

// ── Small pieces ──────────────────────────────────────────────────────────────

const INPUT_CLS =
  "w-full rounded-none bg-transparent border border-ink/20 px-4 py-3 font-sans text-base text-ink placeholder:text-ink-light/60 focus:outline-none focus:border-ink disabled:opacity-60";
const PRIMARY_CLS =
  "w-full micro-copy bg-ink text-paper px-6 py-4 hover:bg-burnt-orange transition-colors duration-300 flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed";
const LINK_CLS =
  "micro-copy text-ink-light hover:text-burnt-orange transition-colors underline-offset-4 hover:underline disabled:opacity-40";

function Field({ label, id, className = "", ...rest }: { label: string; id: string } & InputHTMLAttributes<HTMLInputElement>) {
  return (
    <div className="mb-5">
      <label htmlFor={id} className="micro-copy text-ink-light block mb-2">
        {label}
      </label>
      <input id={id} {...rest} className={`${INPUT_CLS} ${className}`} />
    </div>
  );
}

function PasswordHint({ password, id }: { password: string; id: string }) {
  const c = checkPassword(password);
  const rules: [boolean, string][] = [
    [c.length, "10 characters or more"],
    [c.upper, "An upper case letter"],
    [c.lower, "A lower case letter"],
    [c.digit, "A number"],
  ];
  return (
    <ul id={id} aria-live="polite" className="mb-5 -mt-2 grid grid-cols-2 gap-x-4 gap-y-1">
      {rules.map(([met, text]) => (
        <li key={text} className={`font-sans text-xs flex items-center gap-1.5 ${met ? "text-emerald-accent" : "text-ink-light"}`}>
          <Check size={11} strokeWidth={2} className={met ? "opacity-100" : "opacity-30"} aria-hidden="true" />
          <span>
            {text}
            <span className="sr-only">{met ? " (met)" : " (not met)"}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}

function GoogleGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.1C12.4 13.5 17.7 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.6 5.9c4.4-4.1 7-10.1 7-17.6z" />
      <path fill="#FBBC05" d="M10.5 28.7a14.5 14.5 0 0 1 0-9.4l-7.9-6.1a24 24 0 0 0 0 21.6l7.9-6.1z" />
      <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.6-5.9c-2.1 1.4-4.8 2.3-8.3 2.3-6.3 0-11.6-4-13.5-9.8l-7.9 6.1C6.5 42.6 14.6 48 24 48z" />
    </svg>
  );
}

const TITLES: Record<Exclude<AuthStep, "done">, { kicker: string; title: string }> = {
  choose: { kicker: "Private Access", title: "Welcome to TravalBee." },
  "sign-in": { kicker: "Sign In", title: "Welcome back." },
  "sign-up": { kicker: "Create Account", title: "Begin your passport." },
  code: { kicker: "Verify Email", title: "Check your email." },
  forgot: { kicker: "Reset Password", title: "Regain access." },
  reset: { kicker: "Reset Password", title: "Choose a new password." },
};

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])';

// Screen order of the sign-up step, for focusing the first problem.
const SIGN_UP_ORDER = ["firstName", "lastName", "username", "email", "password", "confirmPassword", ...PROFILE_FIELD_ORDER.slice(3)];

// ── Dialog ────────────────────────────────────────────────────────────────────

export default function AuthDialog({ returnTo, initialStep, initialError, onClose, onSignedIn }: Props) {
  const [state, dispatch] = useReducer(flowReducer, undefined, () =>
    initialFlowState({ step: initialStep, error: initialError ?? null }),
  );
  const { step, busy } = state;

  const [mounted, setMounted] = useState(false);
  const [googleBusy, setGoogleBusy] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const panelRef = useRef<HTMLDivElement>(null);
  const turnstileRef = useRef<TurnstileHandle>(null);
  const titleId = useId();
  const hintId = useId();

  // Sign-up details live in memory for as long as this dialog does (signupDraft.ts).
  const signUp = useProfileForm({ initial: () => emptyDraft(), create: true });
  const [confirmPassword, setConfirmPassword] = useState("");
  const [accountErrors, setAccountErrors] = useState<Partial<Record<string, string>>>({});
  const [checking, setChecking] = useState(false);
  const draftRef = useRef<SignupDraft | null>(null);
  const confirmedEmailRef = useRef<string | null>(null);
  const openRef = useRef(true);

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    openRef.current = true;
    return () => { openRef.current = false; };
  }, []);

  const handleClose = useCallback(() => {
    dispatch({ type: "CLOSE" }); // drops the password and every other field
    onClose();
  }, [onClose]);

  // Escape closes (not mid-request).
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) handleClose();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, handleClose]);

  // Body scroll lock + restore focus to the trigger on close.
  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  // Move focus into the dialog whenever the step changes.
  useEffect(() => {
    if (!mounted) return;
    setToken(null);
    setConfirmPassword("");
    setAccountErrors({});
    const target = panelRef.current?.querySelector<HTMLElement>("[data-autofocus]");
    (target ?? panelRef.current)?.focus();
  }, [step, mounted]);

  // The sign-up form is long: bring a new error message into view.
  useEffect(() => {
    if (state.error && panelRef.current) panelRef.current.scrollTop = 0;
  }, [state.error]);

  // iOS Safari restores the page from the back/forward cache after a Google round trip.
  useEffect(() => {
    const onPageShow = (e: PageTransitionEvent) => { if (e.persisted) setGoogleBusy(false); };
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  // Resend cooldown ticker.
  useEffect(() => {
    if (cooldownUntil <= Date.now()) return;
    const id = setInterval(() => {
      setNow(Date.now());
      if (Date.now() >= cooldownUntil) clearInterval(id);
    }, 500);
    return () => clearInterval(id);
  }, [cooldownUntil]);

  function trapTab(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || !panelRef.current) return;
    const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === panelRef.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }

  const captchaReady = !TURNSTILE_SITE_KEY || token !== null;
  const email = normalizeEmail(state.email);
  const secondsLeft = cooldownSeconds(cooldownUntil, now);

  /** Returns the failure code, or null once signed in. */
  async function finishSignIn(password: string): Promise<AuthErrorCode | null> {
    const res = await authFetch("/api/auth/sign-in", { email, password });
    if (!res.ok) {
      dispatch({ type: "FAIL", code: res.code });
      return res.code;
    }
    // Before the app hears of the sign-in, so the profile gate finds the profile already there.
    const saved = await saveSignupDetails(draftRef.current, confirmedEmailRef.current, res.user);
    draftRef.current = null;
    if (saved === "failed") toast.error("Details Not Saved", { description: "You are signed in. Please complete your profile to save them." });
    dispatch({ type: "SIGNED_IN" });
    await onSignedIn();
    return null;
  }

  async function onSignIn(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    dispatch({ type: "SUBMIT" });
    await finishSignIn(state.password);
  }

  function checkAccountFields(): Partial<Record<string, string>> {
    const found: Partial<Record<string, string>> = {};
    if (!isPlausibleEmail(email)) found.email = "Enter a valid email address.";
    if (!checkPassword(state.password).valid || state.password.length > 128) found.password = messageForCode("INVALID_PASSWORD");
    if (confirmPassword !== state.password) found.confirmPassword = "The passwords do not match.";
    return found;
  }

  async function onSignUp(e: FormEvent) {
    e.preventDefault();
    if (busy || checking) return;
    setChecking(true);
    const account = checkAccountFields();
    setAccountErrors(account);
    const invalid = firstInvalid({ ...(await signUp.validate()), ...account }, SIGN_UP_ORDER);
    setChecking(false);
    if (!openRef.current) return; // closed while the username was being checked
    if (invalid) return focusField("auth", invalid);
    dispatch({ type: "SUBMIT" });
    const res = await authFetch("/api/auth/sign-up", { email, password: state.password, turnstileToken: token ?? undefined });
    turnstileRef.current?.reset();
    if (!res.ok) return dispatch({ type: "FAIL", code: res.code });
    draftRef.current = { email, values: signUp.values };
    setCooldownUntil(Date.now() + CODE_RESEND_COOLDOWN_MS);
    setNow(Date.now());
    dispatch({ type: "SIGN_UP_OK" });
  }

  async function onConfirm(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!isCodeComplete(state.code)) return dispatch({ type: "FAIL", code: "CODE_MISMATCH" });
    dispatch({ type: "SUBMIT" });
    const res = await authFetch("/api/auth/confirm", { email, code: state.code.trim() });
    if (!res.ok) return dispatch({ type: "FAIL", code: res.code });
    confirmedEmailRef.current = email;
    if (!state.password) return dispatch({ type: "GO", step: "sign-in", notice: NOTICES.verifiedSignIn });
    dispatch({ type: "CONFIRM_OK" });
    const failed = await finishSignIn(state.password);
    if (failed) {
      // The email is verified; let the user retry from the sign-in form (password is dropped).
      const transient = failed === "RATE_LIMITED" || failed === "UNAVAILABLE";
      dispatch({ type: "GO", step: "sign-in", notice: NOTICES.verifiedSignIn, error: transient ? messageForCode(failed) : null });
    }
  }

  async function onResend() {
    if (busy || secondsLeft > 0) return;
    dispatch({ type: "SUBMIT" });
    const res = await authFetch("/api/auth/resend-code", { email, turnstileToken: token ?? undefined });
    turnstileRef.current?.reset();
    if (!res.ok) return dispatch({ type: "FAIL", code: res.code });
    setCooldownUntil(Date.now() + CODE_RESEND_COOLDOWN_MS);
    setNow(Date.now());
    dispatch({ type: "RESEND_OK" });
  }

  async function onForgot(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    dispatch({ type: "SUBMIT" });
    const res = await authFetch("/api/auth/forgot-password", { email, turnstileToken: token ?? undefined });
    turnstileRef.current?.reset();
    if (!res.ok) return dispatch({ type: "FAIL", code: res.code });
    dispatch({ type: "FORGOT_OK" });
  }

  async function onReset(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!checkPassword(state.newPassword).valid) return dispatch({ type: "FAIL", code: "INVALID_PASSWORD" });
    dispatch({ type: "SUBMIT" });
    const res = await authFetch("/api/auth/reset-password", { email, code: state.code.trim(), newPassword: state.newPassword });
    if (!res.ok) return dispatch({ type: "FAIL", code: res.code });
    dispatch({ type: "RESET_OK" });
  }

  function startGoogle() {
    setGoogleBusy(true);
    window.location.assign(googleStartUrl(returnTo));
  }

  const go = (to: AuthStep) => dispatch({ type: "GO", step: to });
  const submitLabel = (idle: string, pending: string): ReactNode =>
    busy ? (
      <>
        <Loader2 size={12} className="animate-spin" aria-hidden="true" />
        {pending}
      </>
    ) : (
      idle
    );

  const heading = step === "done" ? null : TITLES[step];
  const locked = busy || checking; // sign-up step: also while the username is being checked

  function renderStep(): ReactNode {
    switch (step) {
      case "choose":
        return (
          <div>
            <button
              type="button"
              data-autofocus
              onClick={startGoogle}
              disabled={googleBusy}
              className="w-full micro-copy border border-ink/20 px-6 py-4 text-ink hover:bg-ink hover:text-paper transition-colors flex items-center justify-center gap-3 disabled:opacity-60"
            >
              {googleBusy ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : <GoogleGlyph />}
              Continue with Google
            </button>
            <div className="flex items-center gap-4 my-6" aria-hidden="true">
              <span className="flex-1 h-px bg-ink/10" />
              <span className="micro-copy text-ink-light">or</span>
              <span className="flex-1 h-px bg-ink/10" />
            </div>
            <button type="button" onClick={() => go("sign-in")} className={PRIMARY_CLS}>
              Continue with email
            </button>
            <p className="text-center mt-6">
              <button type="button" onClick={() => go("sign-up")} className={LINK_CLS}>
                New here? Create an account
              </button>
            </p>
          </div>
        );

      case "sign-in":
        return (
          <form onSubmit={onSignIn}>
            <Field id="auth-email" label="Email" type="email" name="email" autoComplete="email" inputMode="email" required
              data-autofocus disabled={busy} value={state.email}
              onChange={(e) => dispatch({ type: "FIELD", field: "email", value: e.target.value })} />
            <Field id="auth-password" label="Password" type="password" name="password" autoComplete="current-password" required
              disabled={busy} value={state.password}
              onChange={(e) => dispatch({ type: "FIELD", field: "password", value: e.target.value })} />
            <button type="submit" disabled={busy} className={PRIMARY_CLS}>{submitLabel("Sign In", "Signing in…")}</button>
            <div className="flex flex-wrap items-center justify-between gap-3 mt-6">
              <button type="button" onClick={() => go("forgot")} disabled={busy} className={LINK_CLS}>Forgot password?</button>
              <button type="button" onClick={() => go("sign-up")} disabled={busy} className={LINK_CLS}>Create an account</button>
            </div>
            <p className="text-center mt-5">
              <button type="button" onClick={() => go("choose")} disabled={busy} className={LINK_CLS}>Other options</button>
            </p>
          </form>
        );

      case "sign-up":
        return (
          <form onSubmit={onSignUp} noValidate>
            <NameFields form={signUp} prefix="auth" disabled={locked} autoFocusFirst />
            {/* "username" so password managers save the address, which is what people sign in with. */}
            <TextField id="auth-email" label="Email" type="email" name="email" autoComplete="username" inputMode="email" required
              disabled={locked} value={state.email} error={accountErrors.email}
              onChange={(e) => { dispatch({ type: "FIELD", field: "email", value: e.target.value }); setAccountErrors((x) => ({ ...x, email: undefined })); }} />
            <TextField id="auth-password" label="Password" type="password" name="new-password" autoComplete="new-password" required
              aria-describedby={hintId} disabled={locked} value={state.password} error={accountErrors.password}
              onChange={(e) => { dispatch({ type: "FIELD", field: "password", value: e.target.value }); setAccountErrors((x) => ({ ...x, password: undefined })); }} />
            <PasswordHint id={hintId} password={state.password} />
            <TextField id="auth-confirmPassword" label="Confirm password" type="password" name="confirm-password" autoComplete="new-password" required
              disabled={locked} value={confirmPassword} error={accountErrors.confirmPassword}
              onChange={(e) => { setConfirmPassword(e.target.value); setAccountErrors((x) => ({ ...x, confirmPassword: undefined })); }}
              onBlur={() => afterPress(() => { if (confirmPassword && confirmPassword !== state.password) setAccountErrors((x) => ({ ...x, confirmPassword: "The passwords do not match." })); })} />
            <ContactFields form={signUp} prefix="auth" disabled={locked} />
            <MarketingField form={signUp} prefix="auth" disabled={locked} />
            <TermsField form={signUp} prefix="auth" disabled={locked} />
            <Turnstile key="ts-sign-up" ref={turnstileRef} onToken={setToken} onError={() => dispatch({ type: "FAIL", code: "CAPTCHA_FAILED" })} />
            <button type="submit" disabled={locked || !captchaReady} className={`${PRIMARY_CLS} mt-2`}>
              {submitLabel("Create Account", "Creating…")}
            </button>
            <div className="flex flex-wrap items-center justify-between gap-3 mt-5">
              <button type="button" onClick={() => go("sign-in")} disabled={locked} className={LINK_CLS}>I have an account</button>
              <button type="button" onClick={() => go("choose")} disabled={locked} className={LINK_CLS}>Other options</button>
            </div>
          </form>
        );

      case "code":
        return (
          <form onSubmit={onConfirm}>
            <p className="font-sans text-sm text-ink-light leading-relaxed mb-5 break-words">
              Enter the code we sent to <span className="text-ink">{email || "your email"}</span>.
            </p>
            <Field id="auth-code" label="Verification code" type="text" name="code" autoComplete="one-time-code" inputMode="numeric"
              pattern="[0-9]*" maxLength={6} required data-autofocus disabled={busy} value={state.code}
              className="tracking-[0.5em]"
              onChange={(e) => dispatch({ type: "FIELD", field: "code", value: e.target.value.replace(/\D/g, "").slice(0, 6) })} />
            <Turnstile key="ts-code" ref={turnstileRef} onToken={setToken} onError={() => dispatch({ type: "FAIL", code: "CAPTCHA_FAILED" })} />
            <button type="submit" disabled={busy || !isCodeComplete(state.code)} className={`${PRIMARY_CLS} mt-2`}>
              {submitLabel("Verify and Continue", "Verifying…")}
            </button>
            <div className="flex flex-wrap items-center justify-between gap-3 mt-6">
              <button type="button" onClick={onResend} disabled={busy || secondsLeft > 0 || !captchaReady} className={LINK_CLS}>
                {secondsLeft > 0 ? `Resend code in ${secondsLeft}s` : "Resend code"}
              </button>
              <button type="button" onClick={() => go("sign-in")} disabled={busy} className={LINK_CLS}>Back to sign in</button>
            </div>
          </form>
        );

      case "forgot":
        return (
          <form onSubmit={onForgot}>
            <p className="font-sans text-sm text-ink-light leading-relaxed mb-5">
              Enter your email and we will send a code to reset your password.
            </p>
            <Field id="auth-email" label="Email" type="email" name="email" autoComplete="email" inputMode="email" required
              data-autofocus disabled={busy} value={state.email}
              onChange={(e) => dispatch({ type: "FIELD", field: "email", value: e.target.value })} />
            <Turnstile key="ts-forgot" ref={turnstileRef} onToken={setToken} onError={() => dispatch({ type: "FAIL", code: "CAPTCHA_FAILED" })} />
            <button type="submit" disabled={busy || !captchaReady} className={`${PRIMARY_CLS} mt-2`}>
              {submitLabel("Send Code", "Sending…")}
            </button>
            <p className="text-center mt-6">
              <button type="button" onClick={() => go("sign-in")} disabled={busy} className={LINK_CLS}>Back to sign in</button>
            </p>
          </form>
        );

      case "reset":
        return (
          <form onSubmit={onReset}>
            <Field id="auth-code" label="Verification code" type="text" name="code" autoComplete="one-time-code" inputMode="numeric"
              pattern="[0-9]*" maxLength={6} required data-autofocus disabled={busy} value={state.code}
              className="tracking-[0.5em]"
              onChange={(e) => dispatch({ type: "FIELD", field: "code", value: e.target.value.replace(/\D/g, "").slice(0, 6) })} />
            <Field id="auth-reset-password" label="New password" type="password" name="new-password" autoComplete="new-password" required
              aria-describedby={hintId} disabled={busy} value={state.newPassword}
              onChange={(e) => dispatch({ type: "FIELD", field: "newPassword", value: e.target.value })} />
            <PasswordHint id={hintId} password={state.newPassword} />
            <button type="submit" disabled={busy || !isCodeComplete(state.code)} className={`${PRIMARY_CLS} mt-2`}>
              {submitLabel("Update Password", "Updating…")}
            </button>
            <p className="text-center mt-6">
              <button type="button" onClick={() => go("sign-in")} disabled={busy} className={LINK_CLS}>Back to sign in</button>
            </p>
          </form>
        );

      case "done":
        return (
          <p className="font-sans text-sm text-ink-light flex items-center gap-2" role="status">
            <Loader2 size={14} className="animate-spin" aria-hidden="true" />
            Signing you in&hellip;
          </p>
        );
    }
  }

  if (!mounted) return null;

  return createPortal(
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.2 }}
      className="fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto"
      style={{ backgroundColor: "rgba(10,10,10,0.45)" }}
      // A stray click must not throw away a half-filled sign-up, or the code step that follows it.
      onClick={(e) => { if (e.target === e.currentTarget && !busy && step !== "sign-up" && step !== "code") handleClose(); }}
    >
      <motion.div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={trapTab}
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: 8 }}
        transition={{ duration: 0.25, ease: "easeOut" }}
        className="relative bg-paper border border-ink/10 w-full max-w-md mx-4 my-4 p-6 sm:p-8 max-h-[calc(100dvh-2rem)] overflow-y-auto focus:outline-none"
        style={{ backgroundColor: "#F5F0E8" }}
      >
        <button
          type="button"
          onClick={handleClose}
          disabled={busy}
          className="absolute top-4 right-4 p-1 text-ink-light hover:text-ink transition-colors disabled:opacity-40"
          aria-label="Close"
        >
          <X size={16} strokeWidth={1.5} />
        </button>

        {heading && (
          <div className="mb-6 pr-8">
            <p className="micro-copy text-burnt-orange mb-1">{heading.kicker}</p>
            <h2 id={titleId} className="font-serif italic text-3xl text-ink leading-tight">
              {heading.title}
            </h2>
          </div>
        )}
        {!heading && <h2 id={titleId} className="sr-only">Signing in</h2>}

        <div aria-live="polite">
          {state.notice && (
            <p role="status" className="font-sans text-sm text-ink bg-paper-dark border border-ink/10 px-4 py-3 mb-5">
              {state.notice}
            </p>
          )}
          {state.error && (
            <p role="alert" className="font-sans text-sm text-burnt-orange border border-burnt-orange/30 px-4 py-3 mb-5">
              {state.error}
            </p>
          )}
        </div>

        <motion.div
          key={step}
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: "easeOut" }}
        >
          {renderStep()}
        </motion.div>
      </motion.div>
    </motion.div>,
    document.body,
  );
}
