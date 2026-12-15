# TravalBee infrastructure (Terraform)

Modular layout. Roots compose reusable modules; modules never configure the provider.

```
infra/
  bootstrap/        S0 root: state bucket, audit trail, budget. Local state, applied once.
  modules/
    state-backend/  private versioned S3 bucket for Terraform state
    audit/          CloudTrail + log bucket + Access Analyzer
    cost-guardrails/ tag-scoped budget + cost-anomaly alerts
    dns/ acm-certificate/ ses-domain/   Route 53 zone, ACM certificates, SES identity (S2, applied);
                    ses-domain also holds the MAIL FROM domain, DMARC record and bounce/complaint alarms
    network/        public-only VPC (no NAT), ALB and task security groups (S2 step 1)
    ecr/            image repository, immutable tags, scan on push (S2 step 1)
    secrets/        SSM SecureString parameters under /travalbee/prod/*, owner-set or generated (S2 step 2)
    github-oidc/    GitHub OIDC provider + travalbee-github-deploy role (ECR push, ECS rollout) (S2 step 2)
    alb/            ALB (CloudFront-only, X-Origin-Verify rule), target group, origin.travalbee.com alias (S2 step 3)
    ecs-service/    cluster travalbee, service travalbee-app (Fargate ARM64), roles, logs, autoscaling (S2 step 3)
                    The service ignores task_definition: Terraform changes to env/secrets/roles reach it only via a
                    CI deploy (clone of the latest revision) or a manual `aws ecs update-service`.
    waf/            WAFv2 web ACL, scope CLOUDFRONT (us-east-1): managed groups + per-IP rate rules (S2 step 4)
    cloudfront/     distribution, cache policies, behaviours, staging alias records (S2 step 4)
    observability/  SNS topic travalbee-alarms (email), log metric filters, ECS and ALB alarms (S2 step 5)
                    No CloudFront alarms: SNS is not allowed in us-east-1. Needs -var alert_email=<mailbox>.
    cron-scheduler/ EventBridge Scheduler (group travalbee) -> Lambda travalbee-cron-invoker (Node 22, arm64) -> app
                    /api/cron/*; schedules DISABLED until cutover; alarms on Lambda errors and a missing news run (S2 step 6)
                    Unit tests: node --test modules/cron-scheduler/src/index.test.mjs
    cognito/        user pool + confidential app client + Google identity provider + hosted domain + Pre sign-up Lambda
                    (links Google to an existing email account, deletes unconfirmed squatters); replaces Clerk. Used twice in
                    envs/prod: `cognito` (auth.travalbee.com) and `cognito_dev` (localhost, prefix domain).
                    Unit tests: node --test modules/cognito/lambda/pre-signup/index.test.mjs
  envs/prod/        (S2) the production stack; S3 backend in the bucket made by bootstrap
```

Module still planned for `envs/prod` (S2): `bedrock-access`.

## Rules

- Region: **us-east-2** for workloads. The OpsisX organization policy allows only global services in
  us-east-1 (CloudFront certificate, WAF, Route 53, IAM), so use a provider alias for those.
- Every resource is tagged `Project=travalbee` through provider `default_tags` and named `travalbee-*`.
  The account is shared with other OpsisX products; never touch their resources.
- No secrets in code or in `*.tfvars` committed to git. Pass sensitive inputs with `-var`. The only secrets in
  Terraform state are `ORIGIN_VERIFY` and the Cognito app client secret (documented exceptions, see
  `docs/aws-infra-requirements.md`).
- Pin provider versions; commit `.terraform.lock.hcl`; run `terraform fmt` and `validate` before every PR.

## Apply the bootstrap

```
cd infra/bootstrap
terraform init
terraform plan -var alert_email=<mailbox> -out=tfplan
terraform apply tfplan
```

## Cognito (sign-in)

Applied in this order (the owner does it; see "Cognito" in `docs/aws-infra-requirements.md` for the full steps):

```
terraform apply                       # pools, certificate, DNS, SES MAIL FROM/DMARC, secrets, WAF rules
scripts/set-aws-secrets.ps1 -Apply    # GOOGLE_OAUTH_CLIENT_ID/SECRET, TURNSTILE_SECRET_KEY (from .env.local)
scripts/set-google-idp.ps1 -Apply     # writes the Google OAuth client into the pool(s); -Dev for the dev pool
```

The pool cannot be destroyed while `deletion_protection = ACTIVE`; the email attribute schema cannot change after
creation (Terraform would replace the pool). Both are intended.
