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
                    dns gate_records are records a certificate waits for (hashicorp/time);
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
    cloudfront/     distribution, cache policies, behaviours, staging alias records (S2 step 4), and the
                    www -> apex 301 function (www-redirect.js; test: node --test scripts/test-www-redirect.mjs)
    observability/  SNS topic travalbee-alarms (email), log metric filters, ECS and ALB alarms (S2 step 5)
                    No CloudFront alarms: SNS is not allowed in us-east-1. Needs -var alert_email=<mailbox>.
    cron-scheduler/ EventBridge Scheduler (group travalbee) -> Lambda travalbee-cron-invoker (Node 22, arm64) -> app
                    /api/cron/*; schedules DISABLED until cutover (see the runbook below); alarms on Lambda errors and a missing news run (S2 step 6)
                    Unit tests: node --test modules/cron-scheduler/src/index.test.mjs
    cognito/        user pool + confidential app client + Google identity provider + hosted domain + Pre sign-up Lambda
                    (links Google to an existing email account, deletes unconfirmed squatters). Used twice in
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

## Cutover runbook (travalbee.com to AWS)

`travalbee.com` answers HTTP 402 from Vercel (account blocked), so there is no live site to protect **and no
rollback to Vercel**. Commands are for Git Bash, from the repository root unless a step changes directory. The AWS
account is shared with other OpsisX products: change `travalbee` resources only.

| Stage | `cutover` | Changes | Visible effect |
|-------|-----------|---------|----------------|
| 1 | `false` | Vercel wildcard record removed, `www` CNAME becomes a CAA record, CloudFront certificate replaced by one that includes `www`, `www` redirect function attached to the distribution | None. `staging` and `auth` keep working; `www` and unknown subdomains stop resolving |
| 2 | `true` | Apex and `www` become A/AAAA aliases to CloudFront, both join the distribution, autoscaling minimum 2, cron schedules and alarms on, ALB deletion protection on | `travalbee.com` is served by AWS; `www` answers 301 to it |

### Before you start

1. This code is merged to `main`, you are on an up-to-date `main`, and nobody else is applying Terraform.
2. Prepare Terraform (the second line reads the alarm mailbox without printing it):

   ```bash
   cd infra/envs/prod
   terraform init
   export TF_VAR_alert_email=$(aws sns list-subscriptions-by-topic --topic-arn $(aws sns list-topics --region us-east-2 --query "Topics[?contains(TopicArn,'travalbee-alarms')].TopicArn | [0]" --output text) --region us-east-2 --query 'Subscriptions[?Protocol==`email`].Endpoint | [0]' --output text | tr -d '\r\n[:space:]')
   ```

3. Production settings, checked by the owner:
   - `scripts/set-aws-secrets.ps1` (dry run; PowerShell, repository root) shows every value set, and the database, Redis and Maps values are the
     production ones. Stripe stays on test keys: checkout is switched off (`src/lib/checkout.ts`).
   - The browser Maps key allows the referrer `https://travalbee.com/*`; the Turnstile widget lists `travalbee.com`.
   - `curl -sI https://staging.travalbee.com/news | grep -ci set-cookie` prints `0`.
   - `aws sesv2 get-account --region us-east-2 --query ProductionAccessEnabled` prints `true`.

### Stage 1 (certificate and DNS clean-up)

```bash
terraform plan -out=stage1.tfplan      # gitignored; it contains secrets
```

Expect **5 to add, 5 to change, 3 to destroy**:
- replaced: `module.cert_cloudfront` certificate and its validation waiter;
- added: the `www.travalbee.com` validation record, `aws_cloudfront_function.www_redirect`, `time_sleep.gate["www"]`;
- changed: the distribution (certificate, function), `module.dns` `gate["www"]` (moved from `this["www"]`, CNAME to
  CAA), and the three existing validation records, **in place**;
- destroyed: `this["wild"]` and the old certificate and waiter.

**Stop** if anything else appears, above all any `aws_route53_record` marked "must be replaced".

```bash
terraform apply stage1.tfplan; rm stage1.tfplan
```

It takes several minutes: the DNS change, a 150 s wait (old CNAME answers expire before ACM looks up
`www`), certificate validation, then the distribution deployment. If ACM reports `CAA_ERROR`, the certificate cannot
be revalidated; wait a few minutes and run
`terraform apply -replace=module.cert_cloudfront.aws_acm_certificate.this`. The distribution keeps the old
certificate until a new one is issued.

Verify:

```bash
terraform plan                                                   # No changes
curl -s -o /dev/null -w "%{http_code}\n" https://staging.travalbee.com/api/health      # 200
aws acm describe-certificate --region us-east-1 --query "Certificate.[Status,SubjectAlternativeNames]" \
  --certificate-arn $(aws cloudfront get-distribution --id EKF3V6VFU1TG7 --query Distribution.DistributionConfig.ViewerCertificate.ACMCertificateArn --output text)
                                                                 # ISSUED, includes www.travalbee.com
ZONE=$(aws route53 list-hosted-zones-by-name --dns-name travalbee.com --query "HostedZones[0].Id" --output text)
aws route53 list-resource-record-sets --hosted-zone-id $ZONE \
  --query "ResourceRecordSets[?starts_with(Name,'_') || starts_with(Name,'www') || starts_with(Name,'\\052')].[Name,Type]" --output text
```

The last command must show `www` as CAA only, no `*` record, and a `_...` validation CNAME for `travalbee.com`,
`www`, `staging`, `preview`, `origin` and `auth`. Then sign in with Google on `https://staging.travalbee.com`
(exercises `auth.travalbee.com`).

### Stage 2 (cutover)

1. Point the build at the apex and deploy (staging keeps working; its metadata links point to the apex):

   ```bash
   gh variable set NEXT_PUBLIC_APP_URL --body https://travalbee.com --repo RomaanR/travel-planner-v2
   gh workflow run deploy.yml --ref main --repo RomaanR/travel-planner-v2
   gh run watch --repo RomaanR/travel-planner-v2
   ```

2. Make `true` stick. In `infra/envs/prod/main.tf`, **line 10**, inside `variable "cutover"`, change
   `default     = false` to `default     = true`. Commit it on a branch, merge to `main` and `git pull` (an `infra/`
   change does not trigger a deploy). Never pass `-var cutover=...` in normal use after this.

3. Run two tasks, then apply **straight away** (until the apply raises the autoscaling minimum, an idle service can
   be scaled back to one):

   ```bash
   aws ecs update-service --region us-east-2 --cluster travalbee --service travalbee-app --desired-count 2 > /dev/null
   aws ecs wait services-stable --region us-east-2 --cluster travalbee --services travalbee-app
   cd "$(git rev-parse --show-toplevel)/infra/envs/prod"
   terraform plan -out=stage2.tfplan   # TF_VAR_alert_email set as above
   ```

   Expect **5 to add, about 8 to change, 0 to destroy**: add `apex_aaaa`, `www_a`, `www_aaaa` and the alarms
   `no_healthy_hosts` and `news_missing`; change `apex_a` (in place, `76.76.21.21` to an alias), the distribution
   aliases, the ALB (deletion protection), the autoscaling target, both schedules, the cron Lambda's `BASE_URL` (and
   possibly its scheduler policy, re-read during the apply). **Stop** if `apex_a` is replaced or anything is destroyed.

   ```bash
   terraform apply stage2.tfplan; rm stage2.tfplan
   ```

4. Verify. Resolvers may remember "no such record" for `www` for up to 15 minutes (`ipconfig //flushdns` locally).

   ```bash
   curl -s -o /dev/null -w "%{http_code}\n" https://travalbee.com/api/health             # 200
   curl -sI "https://www.travalbee.com/curate?a=1%202&a=3&b" | grep -iE "^(HTTP|location)"
       # 301, location: https://travalbee.com/curate?a=1%202&a=3&b
   curl -sI http://www.travalbee.com/ | grep -iE "^(HTTP|location)"                      # 301 to https
   curl -s -o /dev/null -w "%{http_code}\n" https://staging.travalbee.com/api/health     # 200
   curl -sI https://travalbee.com/news | grep -ci set-cookie                             # 0
   curl -s -o /dev/null -w "%{http_code}\n" -X POST https://travalbee.com/api/stripe/checkout   # 503
   aws ecs describe-services --region us-east-2 --cluster travalbee --services travalbee-app --query "services[0].[desiredCount,runningCount]"
   aws application-autoscaling describe-scalable-targets --region us-east-2 --service-namespace ecs --resource-ids service/travalbee/travalbee-app --query "ScalableTargets[0].MinCapacity"
   aws scheduler list-schedules --region us-east-2 --group-name travalbee --query "Schedules[].[Name,State]" --output text
   aws elbv2 describe-load-balancer-attributes --region us-east-2 --load-balancer-arn $(aws elbv2 describe-load-balancers --region us-east-2 --names travalbee-alb --query "LoadBalancers[0].LoadBalancerArn" --output text) --query "Attributes[?Key=='deletion_protection.enabled'].Value"
   terraform plan                                                                        # No changes
   ```

   In a browser on `https://travalbee.com`: sign up with email, sign in with Google, generate and save one itinerary,
   check the map and photos, and see "Coming Soon" on `/pricing`. `travalbee-cron-news-missing` may alarm until the
   first news run (05:30 UTC).

### Undo

- **A bad release** (the usual case): keep the DNS and roll the service back to the previous task definition
  revision: `aws ecs update-service --region us-east-2 --cluster travalbee --service travalbee-app --task-definition travalbee-app:<revision>`.
- **Stage 2:** this takes the site offline (the apex goes back to Vercel's 402). Revert the line-10 commit,
  `terraform plan`, `terraform apply`. That removes the apex and `www` aliases, the apex AAAA and `www` A/AAAA
  records, the two alarms, the schedules' enablement, the autoscaling minimum and the ALB deletion protection. Then
  set the desired count back to 1 and, if wanted, `NEXT_PUBLIC_APP_URL` back to `https://staging.travalbee.com` and
  redeploy.
- **Stage 1:** nothing user-visible depends on it, so prefer fixing forward. If it must go, revert only
  `infra/envs/prod/main.tf` (keep the module changes: without the `ignore_changes` in `modules/acm-certificate`, a
  certificate replacement deletes the validation records). Recreating the `www` CNAME can fail once while the CAA
  record still exists; apply again.

On a rebuild from an empty account with `cutover = true`, the Cognito custom domain can fail because the apex A
record (now an alias created after the distribution) does not exist yet; apply again. In the existing stack the apex
record is changed in place, so `auth.travalbee.com` is never affected.
