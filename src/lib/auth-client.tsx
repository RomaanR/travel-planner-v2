"use client";

// Client-side auth facade. Replaces Clerk's React surface (useAuth, SignedIn, SignedOut,
// SignInButton, UserButton, ClerkProvider) on top of the Cognito session routes.
//
// - Session state comes from GET /api/auth/session, fetched once on mount and again on window
//   focus / tab visibility (throttled). Cookies are HttpOnly and never read here.
// - Nothing in this file reads cookies() or headers(), so mounting AuthProvider in the root
//   layout does not make any page dynamic.
// - Sign-in happens in <AuthDialog> (lazy-loaded, portal). Google leaves the page and returns to
//   the same path + query; the guest's sessionStorage itinerary is untouched either way.

import {
  cloneElement,
  createContext,
  isValidElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { MouseEvent as ReactMouseEvent, ReactElement, ReactNode } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import { AnimatePresence } from "framer-motion";
import { toast } from "sonner";
import { initialFromEmail } from "@/components/account/accountModel";
import {
  GOOGLE_FAILED_MESSAGE,
  authFetch,
  buildReturnTo,
  normalizeReturnTo,
  probeSessionWithRetry,
} from "@/components/auth/authFlow";
import type { AuthStep, SessionInfo } from "@/components/auth/authFlow";

const AuthDialog = dynamic(() => import("@/components/auth/AuthDialog"), { ssr: false });

// ── Open-the-dialog bus ───────────────────────────────────────────────────────

export type OpenAuthDialogOptions = {
  /** Same-origin "/path?query" to come back to after Google. Defaults to the current page. */
  returnTo?: string;
  initialStep?: AuthStep;
};

type DialogRequest = { key: number; returnTo?: string; initialStep?: AuthStep; error?: string | null };

const openListeners = new Set<(options: OpenAuthDialogOptions) => void>();

/** Opens the sign-in dialog from anywhere (no-op if no AuthProvider is mounted). */
export function openAuthDialog(options: OpenAuthDialogOptions = {}): void {
  openListeners.forEach((listener) => listener(options));
}

// ── Context ───────────────────────────────────────────────────────────────────

type AuthState = { isLoaded: boolean; session: SessionInfo | null };

type AuthContextValue = AuthState & {
  /** Re-reads the session now (used after sign-in / sign-out). */
  refresh: () => Promise<void>;
};

const AuthContext = createContext<AuthContextValue>({
  isLoaded: false,
  session: null,
  refresh: async () => {},
});

const PASSIVE_REFRESH_MIN_INTERVAL_MS = 30_000;
const RETRY_DELAY_MS = 800;

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [auth, setAuth] = useState<AuthState>({ isLoaded: false, session: null });
  const [dialog, setDialog] = useState<DialogRequest | null>(null);
  const seq = useRef(0);
  const inflight = useRef(false);
  const lastLoad = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    inflight.current = true;
    const probe = await probeSessionWithRetry(undefined, RETRY_DELAY_MS);
    if (mine !== seq.current) return; // a newer read superseded this one
    inflight.current = false;
    lastLoad.current = Date.now();
    setAuth((prev) => {
      // After one retry a failed probe means signed out on first load; later it keeps the last known state.
      const next: AuthState = probe.ok ? { isLoaded: true, session: probe.session } : prev.isLoaded ? prev : { isLoaded: true, session: null };
      const same =
        prev.isLoaded === next.isLoaded &&
        prev.session?.userId === next.session?.userId &&
        prev.session?.email === next.session?.email &&
        prev.session?.provider === next.session?.provider;
      return same ? prev : next;
    });
  }, []);

  // First read, and re-reads when the user comes back to the tab.
  useEffect(() => {
    void refresh();
    const passive = () => {
      if (document.visibilityState === "hidden" || inflight.current) return;
      if (Date.now() - lastLoad.current >= PASSIVE_REFRESH_MIN_INTERVAL_MS) void refresh();
    };
    window.addEventListener("focus", passive);
    document.addEventListener("visibilitychange", passive);
    return () => {
      window.removeEventListener("focus", passive);
      document.removeEventListener("visibilitychange", passive);
    };
  }, [refresh]);

  // openAuthDialog() from anywhere.
  useEffect(() => {
    const listener = (options: OpenAuthDialogOptions) =>
      setDialog({
        key: Date.now(),
        returnTo: options.returnTo ? normalizeReturnTo(options.returnTo) : undefined,
        initialStep: options.initialStep,
      });
    openListeners.add(listener);
    return () => { openListeners.delete(listener); };
  }, []);

  // Returning from a failed Google attempt: show a notice in the dialog and clean the URL.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (url.searchParams.get("auth_error") !== "google") return;
    url.searchParams.delete("auth_error");
    window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
    setDialog({ key: Date.now(), initialStep: "choose", error: GOOGLE_FAILED_MESSAGE });
  }, []);

  const handleSignedIn = useCallback(async () => {
    await refresh();
    setDialog(null);
    router.refresh(); // server components (e.g. /trips) re-read the new cookies
  }, [refresh, router]);

  const value = useMemo<AuthContextValue>(() => ({ ...auth, refresh }), [auth, refresh]);

  return (
    <AuthContext.Provider value={value}>
      {children}
      <AnimatePresence>
        {dialog && (
          <AuthDialog
            key={dialog.key}
            returnTo={dialog.returnTo ?? buildReturnTo(window.location.pathname, window.location.search)}
            initialStep={dialog.initialStep}
            initialError={dialog.error}
            onClose={() => setDialog(null)}
            onSignedIn={handleSignedIn}
          />
        )}
      </AnimatePresence>
    </AuthContext.Provider>
  );
}

// ── Hooks and gates (Clerk-compatible shapes) ─────────────────────────────────

/**
 * Same semantics as Clerk's useAuth: until the first session read resolves, isLoaded is false and
 * isSignedIn / userId are undefined; afterwards isSignedIn is a boolean and userId is string | null.
 */
export function useAuth() {
  const { isLoaded, session, refresh } = useContext(AuthContext);
  return useMemo(
    () => ({
      isLoaded,
      isSignedIn: isLoaded ? session !== null : undefined,
      userId: isLoaded ? (session?.userId ?? null) : undefined,
      refresh,
    }),
    [isLoaded, session, refresh],
  );
}

/** Email and provider of the signed-in user (null when signed out or not loaded yet). */
export function useAuthUser(): SessionInfo | null {
  return useContext(AuthContext).session;
}

export function SignedIn({ children }: { children?: ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  return isLoaded && isSignedIn ? <>{children}</> : null;
}

export function SignedOut({ children }: { children?: ReactNode }) {
  const { isLoaded, isSignedIn } = useAuth();
  return isLoaded && !isSignedIn ? <>{children}</> : null;
}

type SignInButtonProps = {
  /** Accepted for source compatibility with Clerk; the dialog is always a modal. */
  mode?: "modal" | "redirect";
  returnTo?: string;
  children?: ReactNode;
};

/** Wraps its child (usually a <button>) so a click opens the sign-in dialog. */
export function SignInButton({ children, returnTo }: SignInButtonProps) {
  if (isValidElement(children)) {
    const child = children as ReactElement<{ onClick?: (e: ReactMouseEvent<HTMLElement>) => void }>;
    return cloneElement(child, {
      onClick: (e: ReactMouseEvent<HTMLElement>) => {
        child.props.onClick?.(e);
        if (!e.defaultPrevented) openAuthDialog({ returnTo });
      },
    });
  }
  return (
    <button type="button" onClick={() => openAuthDialog({ returnTo })}>
      {children ?? "Sign in"}
    </button>
  );
}

// ── Sign out / account link ───────────────────────────────────────────────────

/** Returns a function that signs out (optionally on every device) and refreshes the UI. */
export function useSignOut() {
  const { refresh } = useContext(AuthContext);
  const router = useRouter();
  return useCallback(
    async (options: { everywhere?: boolean } = {}): Promise<boolean> => {
      const res = await authFetch("/api/auth/sign-out", options.everywhere ? { everywhere: true } : {});
      await refresh();
      router.refresh();
      if (!res.ok) toast.error("Sign Out Failed", { description: res.message });
      return res.ok;
    },
    [refresh, router],
  );
}

/** Replaces Clerk's UserButton: the initial avatar, linking to the /account page. Renders nothing unless a user is signed in. */
export function UserMenu() {
  const user = useAuthUser();
  const pathname = usePathname();
  if (!user) return null;
  return (
    <Link
      href="/account"
      aria-label="Account"
      aria-current={pathname === "/account" ? "page" : undefined}
      className="w-8 h-8 flex items-center justify-center bg-ink text-paper micro-copy tracking-normal hover:bg-burnt-orange transition-colors duration-300 rounded-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink"
    >
      {initialFromEmail(user.email)}
    </Link>
  );
}
