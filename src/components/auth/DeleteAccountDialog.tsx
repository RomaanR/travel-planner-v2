"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { motion } from "framer-motion";
import { Loader2, X } from "lucide-react";
import { authFetch, deleteAccountMessage, googleStartUrl, needsGoogleReauth, normalizeReturnTo, tabTrapTarget } from "./authFlow";

const FOCUSABLE = 'a[href], button:not(:disabled), input:not(:disabled), [tabindex]:not([tabindex="-1"])';

type Props = {
  /** "password" users must re-enter the password; Google users just confirm. */
  provider: string | null;
  onCancel: () => void;
  /** Called after the account is deleted. */
  onDeleted: () => void;
};

export default function DeleteAccountDialog({ provider, onCancel, onDeleted }: Props) {
  const needsPassword = provider !== "google";
  const [mounted, setMounted] = useState(false);
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reauth, setReauth] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape" && !busy) onCancel();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onCancel]);

  useEffect(() => {
    const previouslyFocused = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  useEffect(() => {
    if (mounted) panelRef.current?.querySelector<HTMLElement>("[data-autofocus]")?.focus();
  }, [mounted]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    setReauth(false);
    const res = await authFetch("/api/account/delete", needsPassword ? { password } : {});
    setPassword(""); // never kept after use
    if (!res.ok) {
      setBusy(false);
      setError(deleteAccountMessage(res.code, provider));
      setReauth(needsGoogleReauth(res.code, provider));
      return;
    }
    onDeleted();
  }

  function signInWithGoogleAgain() {
    // Full-page navigation: Google asks for the password again, then the callback brings the user back here.
    window.location.assign(googleStartUrl(normalizeReturnTo(window.location.pathname + window.location.search), { reauth: true }));
  }

  function trapTab(e: ReactKeyboardEvent<HTMLDivElement>) {
    if (e.key !== "Tab" || !panelRef.current) return;
    const items = Array.from(panelRef.current.querySelectorAll<HTMLElement>(FOCUSABLE));
    const active = items.indexOf(document.activeElement as HTMLElement);
    const target = tabTrapTarget(items.length, active, e.shiftKey);
    if (target !== null) {
      e.preventDefault();
      items[target].focus();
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
      onClick={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}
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
        className="bg-paper border border-ink/10 w-full max-w-sm mx-4 my-4 p-6 sm:p-8 focus:outline-none"
        style={{ backgroundColor: "#F5F0E8" }}
      >
        <div className="flex items-start justify-between mb-6">
          <div>
            <p className="micro-copy text-burnt-orange mb-1">Delete Account</p>
            <h2 id={titleId} className="font-serif italic text-3xl text-ink leading-tight">
              Are you sure?
            </h2>
          </div>
          {!busy && (
            <button type="button" onClick={onCancel} className="text-ink-light hover:text-ink transition-colors mt-1" aria-label="Close">
              <X size={16} strokeWidth={1.5} />
            </button>
          )}
        </div>

        <p className="font-sans text-sm text-ink-light leading-relaxed mb-6">
          This permanently deletes your account and your saved journeys. Any unused trips, including Trip Pass trips, are forfeited. This cannot be undone.
        </p>

        <form onSubmit={onSubmit}>
          {needsPassword && (
            <div className="mb-5">
              <label htmlFor="delete-account-password" className="micro-copy text-ink-light block mb-2">
                Confirm your password
              </label>
              <input
                id="delete-account-password"
                data-autofocus
                type="password"
                name="password"
                autoComplete="current-password"
                required
                disabled={busy}
                value={password}
                onChange={(e) => { setPassword(e.target.value); setError(null); }}
                className="w-full rounded-none bg-transparent border border-ink/20 px-4 py-3 font-sans text-base text-ink focus:outline-none focus:border-ink disabled:opacity-60"
              />
            </div>
          )}

          {error && (
            <p role="alert" className="font-sans text-sm text-burnt-orange border border-burnt-orange/30 px-4 py-3 mb-5">
              {error}
            </p>
          )}

          {reauth && (
            <button
              type="button"
              onClick={signInWithGoogleAgain}
              className="w-full micro-copy border border-ink px-4 py-3 mb-5 text-ink hover:bg-ink hover:text-paper transition-colors"
            >
              Sign in with Google again
            </button>
          )}

          <div className="flex items-center gap-3">
            <button
              type="button"
              data-autofocus={needsPassword ? undefined : true}
              onClick={onCancel}
              disabled={busy}
              className="flex-1 micro-copy border border-ink/20 px-4 py-3 text-ink hover:bg-ink/5 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy || (needsPassword && password.length === 0)}
              className="flex-1 micro-copy bg-ink text-paper px-4 py-3 hover:bg-burnt-orange transition-colors duration-300 flex items-center justify-center gap-2 disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {busy ? (
                <>
                  <Loader2 size={12} className="animate-spin" aria-hidden="true" />
                  Deleting&hellip;
                </>
              ) : (
                "Delete Account"
              )}
            </button>
          </div>
        </form>
      </motion.div>
    </motion.div>,
    document.body,
  );
}
