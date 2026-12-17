// Browser side of first-party page-view analytics: when to send, and what. No cookies and no storage; the
// server derives country, device and the anonymous daily visitor hash itself. Kept free of `@/` imports so
// node --test can load it (scripts/test-pageview.mjs).

export const PAGEVIEW_ENDPOINT = "/api/analytics/pageview";

/** Admin pages and API routes are never measured. */
export function isTrackedPath(pathname: string | null | undefined): pathname is string {
  if (!pathname || !pathname.startsWith("/")) return false;
  return !/^\/(?:admin|api)(?:\/|$)/.test(pathname);
}

type PrivacySignals = { doNotTrack?: string | null; globalPrivacyControl?: boolean };

/** Do Not Track ("1" or the older "yes") and Global Privacy Control both mean: send nothing. */
export function trackingOptedOut(nav: PrivacySignals | undefined): boolean {
  return nav?.doNotTrack === "1" || nav?.doNotTrack === "yes" || nav?.globalPrivacyControl === true;
}

/**
 * The JSON body for one view. The referrer (only its origin) goes with the first view of a visit: in later
 * client-side navigations document.referrer still holds the page the visit began on.
 */
export function buildPageViewBody(pathname: string, search: string, referrer: string, first: boolean): string {
  const params = new URLSearchParams(search);
  let origin = "";
  try { origin = first && referrer ? new URL(referrer).origin : ""; } catch { /* not a URL */ }
  const body: Record<string, string> = { path: pathname };
  if (origin && origin !== "null") body.referrer = origin;
  for (const [key, field] of [["utm_source", "utmSource"], ["utm_medium", "utmMedium"], ["utm_campaign", "utmCampaign"]] as const) {
    const value = params.get(key)?.slice(0, 100);
    if (value) body[field] = value;
  }
  return JSON.stringify(body);
}

type Env = {
  navigator: Navigator;
  location: Pick<Location, "search">;
  document: Pick<Document, "referrer">;
  fetch: typeof fetch;
};

/** Sends one view. Never throws and never waits: the page must not notice it. */
export function sendPageView(pathname: string | null, first: boolean, env: Env = window): void {
  try {
    if (!isTrackedPath(pathname) || trackingOptedOut(env.navigator)) return;
    const body = buildPageViewBody(pathname, env.location.search, env.document.referrer, first);
    // sendBeacon survives a page unload; fetch with keepalive is the fallback. The JSON content type is required.
    if (env.navigator.sendBeacon?.(PAGEVIEW_ENDPOINT, new Blob([body], { type: "application/json" }))) return;
    void env.fetch(PAGEVIEW_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      keepalive: true,
      credentials: "omit",
    }).catch(() => {});
  } catch {
    // Analytics must never break the page.
  }
}
