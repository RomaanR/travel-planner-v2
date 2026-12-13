# ADR-0017: LLM through Bedrock with API fallback; email through SES

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** Owner (solutions architect)

## Context
Generation calls the Anthropic API directly with an API key, and email goes through Resend. The owner wants IAM-based access and AWS billing.

## Decision
- Add an LLM adapter selected by `LLM_PROVIDER` (Bedrock or the direct API). Bedrock is the default after a quality regression run; the direct API remains the fallback for quota or parity problems (open decision D5).
- Add an email adapter selected by `EMAIL_PROVIDER` (SES or Resend). SES requires leaving the sandbox and verifying the domain.

## Consequences
No API key to rotate for the LLM, and AWS credits apply. Bedrock quotas on a shared account need a request in week 1. SES is currently in the sandbox in us-east-2.
