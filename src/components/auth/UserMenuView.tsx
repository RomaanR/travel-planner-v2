"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "framer-motion";
import DeleteAccountDialog from "./DeleteAccountDialog";

type Props = {
  email: string | null;
  provider: string | null;
  onSignOut: () => void | Promise<unknown>;
  onSignOutEverywhere: () => void | Promise<unknown>;
  /** Runs after the account has been deleted. */
  onDeleted: () => void;
};

const ITEM_BASE =
  "block w-full text-left micro-copy px-4 py-3 hover:bg-ink hover:text-paper focus:bg-ink focus:text-paper focus:outline-none transition-colors";
const ITEM_CLS = `${ITEM_BASE} text-ink`;

export default function UserMenuView({ email, provider, onSignOut, onSignOutEverywhere, onDeleted }: Props) {
  const [open, setOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  // Looked up by id rather than a ref: AnimatePresence must not be handed a child that carries a ref.
  const menuId = useId();
  const getMenu = useCallback(() => document.getElementById(menuId), [menuId]);

  useEffect(() => setMounted(true), []);

  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) trigger.current?.focus();
  }, []);

  function toggle() {
    if (open) return close(false);
    const r = trigger.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) });
    setOpen(true);
  }

  // Outside click, Escape, and anything that would leave the fixed menu stranded.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent | TouchEvent) => {
      const t = e.target as Node;
      if (!getMenu()?.contains(t) && !trigger.current?.contains(t)) close(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
    const onMove = () => close(false);
    document.addEventListener("mousedown", onDown);
    document.addEventListener("touchstart", onDown);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onMove);
    window.addEventListener("scroll", onMove, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("touchstart", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onMove);
      window.removeEventListener("scroll", onMove, true);
    };
  }, [open, close, getMenu]);

  useEffect(() => {
    if (open) getMenu()?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [open, getMenu]);

  function onMenuKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    const items = Array.from(getMenu()?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown") { e.preventDefault(); items[(i + 1) % items.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(i - 1 + items.length) % items.length]?.focus(); }
    else if (e.key === "Home") { e.preventDefault(); items[0]?.focus(); }
    else if (e.key === "End") { e.preventDefault(); items[items.length - 1]?.focus(); }
    else if (e.key === "Tab") close(false);
  }

  const initial = (email?.trim()[0] ?? "?").toUpperCase();

  return (
    <>
      <button
        ref={trigger}
        type="button"
        onClick={toggle}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Account menu"
        className="w-8 h-8 flex items-center justify-center bg-ink text-paper micro-copy tracking-normal hover:bg-burnt-orange transition-colors duration-300 rounded-none"
      >
        {initial}
      </button>

      {mounted && createPortal(
        <AnimatePresence>
          {open && pos && (
            <motion.div
              id={menuId}
              role="menu"
              aria-label="Account"
              onKeyDown={onMenuKey}
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.2, ease: "easeOut" }}
              className="fixed z-[65] w-60 max-w-[calc(100vw-1rem)] bg-paper border border-ink/10 shadow-sm"
              style={{ top: pos.top, right: pos.right, backgroundColor: "#F5F0E8" }}
            >
              <div className="px-4 py-3 border-b border-ink/10">
                <p className="micro-copy text-ink-light mb-1">Signed in as</p>
                <p className="font-sans text-sm text-ink truncate" title={email ?? undefined}>{email ?? "Your account"}</p>
              </div>
              <button type="button" role="menuitem" className={ITEM_CLS} onClick={() => { close(false); void onSignOut(); }}>
                Sign out
              </button>
              <button type="button" role="menuitem" className={ITEM_CLS} onClick={() => { close(false); void onSignOutEverywhere(); }}>
                Sign out everywhere
              </button>
              <button
                type="button"
                role="menuitem"
                className={`${ITEM_BASE} border-t border-ink/10 text-burnt-orange`}
                onClick={() => { close(false); setDeleting(true); }}
              >
                Delete account
              </button>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}

      <AnimatePresence>
        {deleting && (
          <DeleteAccountDialog
            key="delete-account"
            provider={provider}
            onCancel={() => setDeleting(false)}
            onDeleted={() => { setDeleting(false); onDeleted(); }}
          />
        )}
      </AnimatePresence>
    </>
  );
}
