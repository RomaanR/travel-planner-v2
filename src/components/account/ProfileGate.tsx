"use client";

import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/lib/auth-client";
import { profileGate } from "./gateRules";

/** Sends a signed-in user without a profile to /welcome. Mounted once, inside AuthProvider. */
export default function ProfileGate() {
  const { userId } = useAuth();
  // The path triggers a new look after a navigation; the query is read from the address bar (useSearchParams
  // here would opt every page out of static rendering).
  const pathname = usePathname();
  const router = useRouter();
  const current = useRef(userId);
  current.current = userId;

  useEffect(() => {
    if (!userId) return;
    void profileGate(userId, () => window.location).then((to) => {
      if (to && current.current === userId) router.replace(to);
    });
  }, [userId, pathname, router]);

  return null;
}
