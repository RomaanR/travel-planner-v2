// The soft "complete your profile" gate (ProfileGate.tsx is its React half). It only nudges: any failure
// lets the user carry on, and nothing on the server depends on it.
import { sanitizeReturnTo } from "../../lib/auth/csrf.ts";

/** Pages that must stay reachable without a profile: the form itself, account deletion, legal, shared trips. */
const EXEMPT = [
  "/welcome", "/account", "/terms", "/privacy", "/cookies", "/refunds", "/support", "/faq",
  "/itinerary", "/shared", "/sample", "/admin", "/stream-test",
];

export const shouldGate = (pathname: string): boolean =>
  !EXEMPT.some((path) => pathname === path || pathname.startsWith(`${path}/`));

/** A same-origin path to go to after /welcome, never /welcome itself. */
export function welcomeReturnTo(value: string | null | undefined): string {
  const path = sanitizeReturnTo(value);
  const { pathname } = new URL(path, "http://relative.invalid");
  // "/..//host" resolves to the path "//host", which a later navigation would read as another site.
  return pathname.startsWith("//") || pathname === "/welcome" || pathname.startsWith("/welcome/") ? "/" : path;
}

export const welcomeUrl = (pathname: string, search: string): string =>
  `/welcome?returnTo=${encodeURIComponent(welcomeReturnTo(pathname + search))}`;

const asked = new Set<string>();
const complete = new Set<string>();

/** Call as soon as a profile is saved, before navigating, so the gate cannot send the user back. */
export function markProfileComplete(userId: string): void {
  complete.add(userId);
}

type Here = () => { pathname: string; search: string };
type ProfileFetch = (input: string, init: RequestInit) => Promise<{ ok: boolean; json(): Promise<unknown> }>;

/** Where to send this user, or null to leave them be. Asks the server at most once per user id. */
export async function profileGate(userId: string, here: Here, fetchImpl: ProfileFetch = fetch): Promise<string | null> {
  if (!shouldGate(here().pathname) || asked.has(userId) || complete.has(userId)) return null;
  asked.add(userId);
  try {
    const response = await fetchImpl("/api/account/profile", { credentials: "same-origin", cache: "no-store" });
    if (!response.ok) return null;
    const data = (await response.json()) as { complete?: unknown } | null;
    if (data?.complete !== false) return null;
  } catch {
    return null;
  }
  // The user may have moved on, or saved a profile, while the answer was on its way.
  const { pathname, search } = here();
  return shouldGate(pathname) && !complete.has(userId) ? welcomeUrl(pathname, search) : null;
}
