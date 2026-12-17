/**
 * The one public switch for buying a plan. On: the buy buttons are live and the checkout route creates
 * sessions. Set to false to take paid plans offline again (the route refuses with 503 and every buy button
 * reads "Coming soon").
 */
export const CHECKOUT_ENABLED: boolean = true;

/** Whether the buy buttons are live. */
export const CHECKOUT_UI_ENABLED: boolean = CHECKOUT_ENABLED;

/** The only host a live Stripe key may be used from. */
export const LIVE_CHECKOUT_HOST = "travalbee.com";

function isTestKey(key: string | undefined): boolean {
  return !!key && (key.startsWith("sk_test_") || key.startsWith("rk_test_"));
}

function isLiveKey(key: string | undefined): boolean {
  return !!key && (key.startsWith("sk_live_") || key.startsWith("rk_live_"));
}

/**
 * The checkout route's own check, given the request's Host header. NODE_ENV alone is not proof of the real
 * server (`next start`, Docker and a shell with NODE_ENV=production all load .env.local), so:
 * - NODE_ENV exactly "development" or "test": only a Stripe test key (`sk_test_` / `rk_test_`). A live key
 *   in .env.local can never create a real checkout.
 * - anything else (production, or an unset or misspelled NODE_ENV): only a live key (`sk_live_` / `rk_live_`),
 *   and only when the Host header is exactly travalbee.com. A test key there would create test customers
 *   whose ids poison later live checkouts.
 */
export function checkoutAllowed(host: string | null | undefined): boolean {
  if (!CHECKOUT_ENABLED) return false;
  const key = process.env.STRIPE_SECRET_KEY;
  if (process.env.NODE_ENV === "development" || process.env.NODE_ENV === "test") return isTestKey(key);
  return isLiveKey(key) && host === LIVE_CHECKOUT_HOST;
}
