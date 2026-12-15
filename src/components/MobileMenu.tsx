"use client";

import { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import Link from "next/link";
import Image from "next/image";
import { Menu, X } from "lucide-react";
import { openAuthDialog, useAuth, useSignOut } from "@/lib/auth-client";

// ── Nav items ─────────────────────────────────────────────────────────────────

const NAV_LINKS = [
  { label: "Home",             href: "/" },
  { label: "Curate a Journey", href: "/curate" },
  { label: "My Passport",      href: "/trips" },
  { label: "Dashboard",        href: "/dashboard" },
  { label: "Travel News",      href: "/news" },
  { label: "Pricing",          href: "/pricing" },
  { label: "FAQ",              href: "/faq" },
];

// ── Component ─────────────────────────────────────────────────────────────────

export default function MobileMenu() {
  const [open,    setOpen]    = useState(false);
  const [mounted, setMounted] = useState(false);

  // Portal mount guard — document.body unavailable during SSR
  useEffect(() => { setMounted(true); }, []);

  // Prevent body scroll while overlay is open
  useEffect(() => {
    document.body.style.overflow = open ? "hidden" : "";
    return () => { document.body.style.overflow = ""; };
  }, [open]);

  const { isSignedIn } = useAuth();
  const signOut = useSignOut();

  function close() { setOpen(false); }

  // The sign-in dialog sits below this overlay, so close the menu first.
  function signIn() { close(); openAuthDialog(); }
  async function handleSignOut() { close(); await signOut(); }

  return (
    <>
      {/* ── Hamburger trigger — mobile only ── */}
      <button
        onClick={() => setOpen(true)}
        aria-label="Open navigation"
        className="md:hidden p-3 bg-paper border border-ink/20 rounded-full text-ink shadow-md relative z-[60] flex items-center justify-center"
      >
        <Menu size={18} strokeWidth={1.5} />
      </button>

      {/* ── Full-screen overlay — portalled to document.body ──────────────────
          createPortal escapes the Navbar's backdrop-blur-sm stacking context.
          Without this, fixed inset-0 is anchored to the Navbar element (not
          the viewport), so the overlay only covers the navbar bar height.     */}
      {mounted && createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              initial={{ opacity: 1 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.25, ease: "easeOut" }}
              className="fixed inset-0 z-[9999] bg-paper flex flex-col"
              style={{ backgroundColor: "#F5F0E8" }}
            >
              {/* Header — mirrors Navbar layout */}
              <div className="flex items-center justify-between px-8 py-5 border-b border-ink/5">
                <Link href="/" onClick={close} className="flex items-center gap-3">
                  <Image
                    src="/bee_menu_192x192_transparent.png"
                    alt="TravalBee Logo"
                    width={36}
                    height={36}
                    className="w-9 h-9 object-cover"
                    priority
                  />
                  <span className="font-serif italic text-2xl text-ink leading-none">
                    TravalBee
                  </span>
                </Link>

                <button
                  onClick={close}
                  aria-label="Close navigation"
                  className="flex items-center justify-center p-3 bg-paper border border-ink/20 rounded-full shadow-md text-ink"
                >
                  <X size={18} strokeWidth={1.5} />
                </button>
              </div>

              {/* Nav links — staggered slide-up */}
              <div className="flex flex-col items-center flex-1 px-8 py-6 overflow-y-auto before:content-[''] before:flex-1 after:content-[''] after:flex-1">
                {NAV_LINKS.map((link, i) => (
                  <motion.div
                    key={`${link.label}-${i}`}
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 10 }}
                    transition={{ duration: 0.4, ease: "easeOut", delay: 0.05 + i * 0.08 }}
                  >
                    <Link
                      href={link.href}
                      onClick={close}
                      className="block font-serif italic text-4xl text-ink hover:text-ink-light
                                 transition-colors duration-200 text-center mb-8"
                    >
                      {link.label}
                    </Link>
                  </motion.div>
                ))}

                {/* Account entries - the signed-in state is only known after the first session read */}
                {isSignedIn === true && (
                  <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 10 }}
                    transition={{ duration: 0.4, ease: "easeOut", delay: 0.05 + NAV_LINKS.length * 0.08 }}
                    className="flex flex-col items-center"
                  >
                    <Link
                      href="/account"
                      onClick={close}
                      className="block font-serif italic text-4xl text-ink hover:text-ink-light
                                 transition-colors duration-200 text-center mb-6"
                    >
                      Account
                    </Link>
                    <button onClick={handleSignOut} className="micro-copy text-ink-light hover:text-ink transition-colors py-2">
                      Sign out
                    </button>
                  </motion.div>
                )}
                {isSignedIn === false && (
                  <motion.div
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 10 }}
                    transition={{ duration: 0.4, ease: "easeOut", delay: 0.05 + NAV_LINKS.length * 0.08 }}
                  >
                    <button onClick={signIn} className="micro-copy bg-ink text-paper px-8 py-3 hover:bg-burnt-orange transition-colors duration-300">
                      Sign in
                    </button>
                  </motion.div>
                )}
              </div>

              {/* Footer accent */}
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.35 }}
                className="px-8 py-8 border-t border-ink/5 text-center"
              >
                <p className="micro-copy text-ink-light">Curated Luxury Journeys</p>
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>,
        document.body
      )}
    </>
  );
}
