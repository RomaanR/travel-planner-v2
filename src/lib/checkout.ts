/**
 * The one public switch for buying a plan. Off until Stripe is set up again: the checkout route refuses and
 * every buy button reads "Coming soon". Set to true to turn it on.
 */
export const CHECKOUT_ENABLED: boolean = false;

/**
 * Whether the buy buttons are live. NEXT_PUBLIC_CHECKOUT_TEST=true turns them on for local testing only:
 * a production build ignores it, whatever the environment says.
 */
export const CHECKOUT_UI_ENABLED: boolean =
  CHECKOUT_ENABLED || (process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_CHECKOUT_TEST === "true");

/** The checkout route's own check: through the test flag, only a Stripe test key is accepted. */
export function checkoutAllowed(): boolean {
  if (CHECKOUT_ENABLED) return true;
  return (
    process.env.NODE_ENV !== "production" &&
    process.env.NEXT_PUBLIC_CHECKOUT_TEST === "true" &&
    !!process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_")
  );
}
