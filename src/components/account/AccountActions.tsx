"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { AnimatePresence } from "framer-motion";
import { Loader2 } from "lucide-react";
import { useSignOut } from "@/lib/auth-client";
import DeleteAccountDialog from "@/components/auth/DeleteAccountDialog";

const BUTTON =
  "inline-flex items-center justify-center gap-2 micro-copy px-6 py-3 min-h-[44px] transition-colors duration-300 " +
  "disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink";

/** Sign out of this browser, or of every device (after a small inline confirm). */
export function SessionActions() {
  const router = useRouter();
  const signOut = useSignOut();
  const [busy, setBusy] = useState<"here" | "everywhere" | null>(null);
  const [confirming, setConfirming] = useState(false);

  async function run(everywhere: boolean) {
    if (busy) return;
    setBusy(everywhere ? "everywhere" : "here");
    const ok = await signOut({ everywhere });
    if (ok) {
      router.push("/");
      router.refresh();
    } else {
      setBusy(null); // useSignOut already showed the error toast
    }
  }

  return (
    <div>
      <div className="flex flex-col sm:flex-row gap-3">
        <button
          type="button"
          onClick={() => run(false)}
          disabled={busy !== null}
          className={`${BUTTON} bg-ink text-paper hover:bg-burnt-orange`}
        >
          {busy === "here" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
          Sign out
        </button>
        <button
          type="button"
          onClick={() => setConfirming(true)}
          disabled={busy !== null || confirming}
          aria-expanded={confirming}
          className={`${BUTTON} border border-ink/20 text-ink hover:bg-paper-dark`}
        >
          Sign out of all devices
        </button>
      </div>

      {confirming && (
        <div role="group" aria-label="Confirm sign out of all devices" className="mt-4 border border-ink/10 bg-paper-dark p-5">
          <p className="font-sans text-sm text-ink leading-relaxed mb-4">
            This ends every session on every device, including this one. You will need to sign in again.
          </p>
          <div className="flex flex-col sm:flex-row gap-3">
            <button
              type="button"
              onClick={() => run(true)}
              disabled={busy !== null}
              className={`${BUTTON} bg-ink text-paper hover:bg-burnt-orange`}
            >
              {busy === "everywhere" && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}
              Yes, sign out everywhere
            </button>
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={busy !== null}
              className={`${BUTTON} text-ink-light hover:text-ink`}
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Opens the existing delete-account dialog (password or Google re-auth is handled inside it). */
export function DeleteAccountAction({ userId, provider }: { userId: string; provider: string | null }) {
  const [open, setOpen] = useState(false);

  function onDeleted() {
    try { localStorage.removeItem(`seek_wander_archive:${userId}`); } catch { /* non-fatal */ }
    window.location.assign("/"); // full reload: drops every cached in-memory trace of the session
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className={`${BUTTON} border border-burnt-orange text-burnt-orange hover:bg-burnt-orange hover:text-white`}
      >
        Delete account
      </button>
      <AnimatePresence>
        {open && (
          <DeleteAccountDialog
            key="delete-account"
            provider={provider}
            onCancel={() => setOpen(false)}
            onDeleted={() => { setOpen(false); onDeleted(); }}
          />
        )}
      </AnimatePresence>
    </>
  );
}
