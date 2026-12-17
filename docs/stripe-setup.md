# Stripe setup — paid plans

Code: `src/lib/plans.ts` (tiers and rules), `src/lib/entitlements.ts` (balances), `src/lib/billing.ts` (webhook sync), `src/app/api/stripe/{checkout,webhook,portal}`.

| Tier | Price | Trips | Max days | Stripe object |
|---|---|---|---|---|
| Free | $0 | 1 per rolling 30 days | 3 | none |
| Trip Pass | $4.99 once | 2, valid 12 months | 7 | one-off Checkout (`mode: payment`) |
| Monthly | $6.99 / month | 3 per month | 7 | subscription |
| Annual | $49.99 / year | 3 per month | 7 | subscription |

Guests (no account) get 1 trip of up to 3 days per 30 days per IP.

## Before merging to main
**A merge to `main` deploys automatically.** Apply [`docs/sql/2026-12-pricing.sql`](sql/2026-12-pricing.sql) to the production database **before merging**, and check that it ran to `COMMIT`. If the code lands first, signed-in generation and the balance pages fail.

## How it works
- **Stripe is the source of truth.** Every webhook re-fetches the current object from the Stripe API and overwrites our rows (`Subscription`, `Invoice`, `Dispute`, `TripPass`). Delivery order does not matter.
- **Idempotent and atomic.** The `StripeEvent` row is written in the same DB transaction as the event's effects; rows are keyed by Stripe ids. A failure returns 500 so Stripe retries (up to 3 days).
- **Prices are inline** (`price_data` from `src/lib/plans.ts`). There are no products or price ids to create, and `STRIPE_PRICE_ID` is unused.
- **Subscriber** = any subscription `active`, `trialing` or `past_due`.
- **Plan trips need a paid period.** Stripe moves the period on before it charges, so the trips also need a paid `subscription_create` / `subscription_cycle` invoice for the current period (paid no more than an hour before it started). Until then, and whenever the subscription is `past_due`, the plan gives 0 trips, nothing carries over, and the pages say the trips are on hold until this period's payment is confirmed. Trip Passes are unaffected. A yearly invoice covers all twelve months. After a renewal this lasts until Stripe charges (about an hour).
- **Balances are derived**, not granted: nothing to reset on renewal.
- **Refunds:** a full refund of a Trip Pass removes its unused trips; a partial one is only recorded. A full refund of the invoice for the current period gives 0 subscription trips; it does **not** cancel the subscription, so cancel it in Stripe as well if access should end.
- **Disputes:** an open or lost dispute on a Trip Pass removes its unused trips; winning it restores them. Subscription disputes are recorded and logged (`stripe_dispute`); access is unchanged.
- **One customer per user.** A second subscription is refused (409, the pricing page opens the billing portal). A subscriber can still buy a Trip Pass.
- **Checkout is on** (`CHECKOUT_ENABLED = true` in `src/lib/checkout.ts`; set it to `false` to take paid plans offline: the route answers 503 and every buy button reads "Coming soon"). The checkout route checks the key against where it runs (`checkoutAllowed(host)` in `src/lib/checkout.ts`), before any auth, Stripe or database call:
  - `NODE_ENV` exactly `development` or `test`: only a test key (`sk_test_` / `rk_test_`). A live key in `.env.local` is refused locally, whatever the host.
  - anything else (production, or an unset or misspelled `NODE_ENV`): only a live key (`sk_live_` / `rk_live_`), and only when the request's `Host` header is exactly `travalbee.com`. A production-mode run on localhost (`next start`, Docker, `NODE_ENV=production` in a shell) is refused even with a live key, and a test key in production is refused (it would create test customers whose ids poison later live checkouts).
  - **Never put live keys in `.env.local`.** The live key belongs only in AWS (SSM).
- **Test and live events.** Test-mode events are processed only when `NODE_ENV` is exactly `development` or `test` (local `stripe listen`). Everywhere else (production or an odd `NODE_ENV`) any event that is not `livemode: true` is acknowledged with `{ received: true, ignored: true }` before any database work: a test event must never grant anything on the live database. Live events are processed.

## One-time setup (live)
Done for production unless marked otherwise; keep it as the checklist for a new Stripe account.
1. **Database first:** see "Before merging to main" above.
2. **Customer portal:** Settings → Billing → Customer portal → activate; allow cancellation (at period end) and payment-method updates. **Leave plan switching off**, and do not switch a customer's plan in the Stripe Dashboard either: a switch is billed as `subscription_update`, not as a period invoice, so it gives 0 plan trips until the next `subscription_cycle` invoice (up to a year after a switch to Annual). To change plans, cancel and subscribe again once the old period has ended.
3. **Webhook endpoint:** Developers → Webhooks → add `https://travalbee.com/api/stripe/webhook` with API version `2026-02-25.clover` (matches `src/lib/stripe.ts`) and these events:
   - `checkout.session.completed`
   - `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`
   - `invoice.paid`, `invoice.payment_failed`
   - `charge.refunded`
   - `charge.dispute.created`, `charge.dispute.updated`, `charge.dispute.closed`
4. **Failed payments:** Settings → Billing → Subscriptions and emails → Smart Retries on; after the final retry cancel the subscription (or mark unpaid).
5. **Environment** (ECS task definition and Secrets Manager): `STRIPE_SECRET_KEY` (the live secret or restricted `rk_live_` key), `STRIPE_WEBHOOK_SECRET` (the live endpoint's signing secret), `NEXT_PUBLIC_APP_URL=https://travalbee.com`.
6. `CHECKOUT_ENABLED = true` and deploy. Then run the checklist below.

## First live purchase
Right after the deploy that turns checkout on, with your own account and a real card:
1. **Before buying:** confirm the live webhook endpoint's signing secret (Developers → Webhooks → the endpoint → Signing secret) matches `STRIPE_WEBHOOK_SECRET` in SSM, and that the running task has picked it up. A mismatch means every delivery gets `400`: the customer is charged but nothing is granted.
2. Buy a Trip Pass on `/pricing` ($4.99).
3. In Stripe (live mode) Developers → Webhooks → the endpoint: the first `checkout.session.completed` delivery shows `200`. If it shows `400`, refund the payment, fix the secret and redeploy.
4. The balance page (`/account`) shows 2 trips.
5. Refund the payment in the Stripe Dashboard (full refund). The `charge.refunded` delivery shows `200` and the 2 trips disappear from the balance page.
If step 3 shows anything but `200`, or step 4 or 5 does not change, set `CHECKOUT_ENABLED = false` and deploy while you investigate.

## Owner test plan (local only)

Nothing here may point at production.

### Setup
1. **A throwaway Postgres**, never the production database. Export `DATABASE_URL` and `DIRECT_URL` for it in the shell you run Prisma and the app from, and check them before every Prisma command.
2. **Rehearse the SQL** on it: build the old schema, apply the script, then confirm Prisma sees no difference.
   ```bash
   git show origin/main:prisma/schema.prisma > /tmp/schema.old.prisma
   npx prisma db push --schema /tmp/schema.old.prisma --skip-generate
   psql "$DIRECT_URL" -v ON_ERROR_STOP=1 -f docs/sql/2026-12-pricing.sql
   npx prisma db push    # expect: "already in sync"
   ```
   (Do the `git show` line before this branch is merged; afterwards use the commit before the merge.)
3. `.env.local`: the **dev** Cognito pool, a **non-production** Upstash Redis, `EMAIL_HASH_PEPPER` (any string), `STRIPE_SECRET_KEY=sk_test_…`, `NEXT_PUBLIC_APP_URL=http://localhost:3000`. Each generated trip calls the model and Google for real and costs money.
4. In Stripe **test mode**: disable any webhook endpoint that points at travalbee.com, and save the billing portal settings once.
5. `stripe listen --forward-to localhost:3000/api/stripe/webhook` and put the printed secret in `STRIPE_WEBHOOK_SECRET`.
6. `npm run dev`. Card `4242 4242 4242 4242`, any future date and CVC.

Signed-in generation is limited to 10 an hour in development. If guests get "Unable to process request", set `ALLOW_UNTRUSTED_CLIENT_IP=true` locally. To give a guest another try, delete the `travalbee:guest-trip:development:*` key in the dev Redis.

### Scenarios
| Scenario | Expected |
|---|---|
| Free account: a 3-day trip, then another | first works, second refused with the date the next one is available; calendar stops at 3 days |
| Signed out: a trip, then another | second asks you to sign in |
| Buy a Trip Pass | 2 pass trips, calendar allows 7 days; a 3-day trip uses the free trip first, a 5-day trip uses the pass |
| Buy a second pass | 4 pass trips (on top of what was left) |
| Refund one pass in the dashboard | its unused trips disappear |
| Buy a pass with `4000 0000 0000 0259` | granted, then removed when the dispute arrives |
| Answer that dispute with the evidence text `winning_evidence` | the pass trips come back |
| Monthly | 3 trips; a second subscribe is refused and opens the portal; a Trip Pass can still be bought |
| Cancel Monthly in the portal | access stays until the period ends |
| Annual | 3 trips, not 36. After using some, move the subscription **and** its charges back a month (SQL below): 3 again |
| Unpaid renewal: move the period start to now (SQL below) | 0 plan trips and the "trips are on hold" message; passes still work |
| Force a failure (restart with `BEDROCK_MODEL_ID=does-not-exist`) | an error, and the balance is unchanged |
| Resend a webhook from the dashboard or `stripe events resend` | nothing changes |

```sql
-- Throwaway database only. A later subscription webhook restores the real period.
UPDATE "Subscription" SET "currentPeriodStart" = "currentPeriodStart" - interval '1 month' WHERE "userId" = '<sub>';
UPDATE "TripCharge" SET "createdAt" = "createdAt" - interval '1 month' WHERE "userId" = '<sub>';

-- Unpaid renewal (throwaway database only, on a subscription bought more than an hour ago,
-- or set the Invoice "paidAt" back a day first).
UPDATE "Subscription" SET "currentPeriodStart" = now() AT TIME ZONE 'UTC' WHERE "userId" = '<sub>';
```


### Renewal with a Stripe test clock
A test clock moves Stripe's time, **not the app's**: the app counts used trips by the real clock. So the clock shows the hold and its release faithfully, but the monthly count does not reset by itself.

1. In test mode, create a test clock (frozen at the current time) with a customer on it. Sign in once, then on the throwaway database: `UPDATE "UserProfile" SET "stripeCustomerId" = 'cus_…' WHERE "id" = '<sub>';`
2. Subscribe to Monthly and create one trip: 2 left.
3. Advance the clock to a few minutes **after** the period end (Stripe drafts the renewal invoice and charges it about an hour later). Expected: 0 plan trips and the "on hold" message.
4. Advance the clock two more hours. Expected: `invoice.paid` arrives and the hold lifts. It still shows 2, because the trip from step 2 is recent by the real clock.
5. Run the `"TripCharge"` update from the SQL above (not the `"Subscription"` one): 3 again.

The reset itself, on real dates, is covered by `scripts/test-plans.mjs` and `scripts/test-entitlements.mjs`.

