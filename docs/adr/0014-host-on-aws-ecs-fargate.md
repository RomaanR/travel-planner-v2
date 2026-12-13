# ADR-0014: Host on AWS: ECS Fargate (ARM64), one task, behind ALB and CloudFront

- **Status:** Proposed
- **Date:** 2026-12-13
- **Deciders:** Owner (solutions architect)
- **Supersedes:** ADR-0003 (hosting platform: Vercel + Supabase)

## Context
TravalBee runs on Vercel. The owner wants as much as possible on AWS, under the OpsisX organization's existing account (058101181004), with products separated by tags. The itinerary stream runs up to 290 s and must keep running after the client disconnects. Target load is about 100 concurrent users, with no high-availability requirement and low cost as a priority.

## Decision
- Run the Next.js app as one ECS Fargate ARM64 task (autoscaling 1 to 3) behind an ALB, fronted by CloudFront and a small WAF.
- Workloads live in **us-east-2**. The organization's service control policy allows only global services in us-east-1 (ACM for CloudFront, WAF, Route 53, IAM) and leaves us-east-2 open.
- Public subnets only, no NAT gateway. Task security group accepts port 3000 from the ALB only.
- Supabase Postgres, Upstash Redis, Stripe and Google APIs stay where they are. No data migration.
- Separation from other OpsisX products is by tag (Project=travalbee) and a `travalbee-` name prefix, not by account.
- Terraform with S3 state; GitHub Actions with OIDC.

## Consequences
- Roughly $79 a month recommended size; one task means a deploy can drop a generation still running after the 120 s stop timeout.
- Tags separate cost reporting only. IAM, CloudTrail and quotas are shared with the OpsisX website, so TravalBee roles are scoped by tag.
- Rollback is a DNS change while Vercel stays deployed for 7 days.

## Alternatives rejected
Lambda behind CloudFront (origin timeout ceiling, no after-response work), Amplify (lower SSR timeout), a separate AWS account (owner chose one shared account).
