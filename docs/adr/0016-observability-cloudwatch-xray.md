# ADR-0016: Observability: CloudWatch and X-Ray; Sentry and Vercel Analytics removed

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** Owner (solutions architect)

## Context
Errors go to Sentry and page analytics to Vercel Analytics. The owner wants one provider and one bill.

## Decision
- Structured JSON logs to CloudWatch Logs through a single `reportError()` helper, with metric filters, alarms and a dashboard.
- Traces through X-Ray using an ADOT sidecar.
- Replace `@vercel/analytics` with a small analytics wrapper.
- **No browser-side capture (CloudWatch RUM rejected, owner decision D6, 2026-12-13).** Server-side logging only; revisit if browser-only failures cannot be explained from server logs.
- Remove Sentry once CloudWatch alarms are verified on production.

## Consequences
Weaker issue grouping than Sentry and no funnel interface. Lower cost and one set of credentials.
