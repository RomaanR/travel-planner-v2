# ADR-0015: Identity: Cognito with a UserIdentity mapping table

- **Status:** Superseded by `docs/COGNITO_MIGRATION_PLAN.md` (fresh start: no `UserIdentity` table, no `AUTH_PROVIDER` switch; Clerk has been removed)
- **Date:** 2026-12-13
- **Deciders:** Owner (solutions architect)

## Context
Clerk is used for sign-in in 22 files. The owner wants to move off Clerk and keep identity on AWS. Existing `userId` columns and Stripe links must not be rewritten.

## Decision
Use Amazon Cognito and add a `UserIdentity(cognitoSub, userId)` table so existing `userId` values keep working. Switch behind an `AUTH_PROVIDER` setting and keep Clerk available for 30 days after cutover. The session mechanism (Amplify adapter or Auth.js) is decided during the Cognito stage.

## Consequences
- No rewrite of user-owned data; reversible.
- Cognito is free up to 10,000 monthly active users.
- Users need a migration path chosen from the Clerk user count and sign-in methods (open decision D3).
- Removing Clerk unblocks a later Next.js 15 upgrade.
