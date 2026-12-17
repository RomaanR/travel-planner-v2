"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { sendPageView } from "@/lib/pageviewClient";

// Sends one anonymous page view per route change (see src/lib/pageviewClient.ts). Renders nothing.
// usePathname only: useSearchParams would push every page that mounts this layout into client-side
// rendering. The query string is read from the window inside the effect instead.
export default function PageViewTracker() {
  const pathname = usePathname();
  const last = useRef<string | null>(null);

  useEffect(() => {
    if (last.current === pathname) return; // React strict mode runs effects twice in development
    sendPageView(pathname, last.current === null);
    last.current = pathname;
  }, [pathname]);

  return null;
}
