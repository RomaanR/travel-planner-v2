// Production stack, composed from modules. S2 adds the network, ECS, ALB, CloudFront and the
// rest; so far: DNS, the certificates and SES identity requested in S0, then the network, ECR, secrets,
// ALB, ECS service and (S2 step 4) the WAF web ACL and CloudFront distribution.

// At cutover (runbook: infra/README.md) flip this default to true and commit it, rather than passing
// -var: a later apply without the flag would otherwise move the apex back to Vercel and undo the rest.
variable "cutover" {
  description = "true: apex and www point to CloudFront, autoscaling minimum on (min_capacity below), cron schedules and alarms on, ALB deletion protection on."
  type        = bool
  default     = true
}

variable "alert_email" {
  description = "Mailbox for alarm notifications. No default: pass with -var or a gitignored tfvars file; never commit it."
  type        = string
  sensitive   = true
}

variable "origin_verify_previous" {
  description = "Previous X-Origin-Verify value, set only during a rotation so the ALB accepts old and new."
  type        = string
  default     = null
  sensitive   = true
}

variable "domain" {
  type    = string
  default = "travalbee.com"
}

locals {
  // Cognito's hosted domain: Google sign-in redirects through it, the app's token exchange calls it.
  auth_domain = "auth.${var.domain}"

  // Escape helper: Route 53 requires TXT values to be wrapped in quotes.
  q = "\""

  caa_values = [
    "0 issue ${local.q}amazon.com${local.q}",
    "0 issue ${local.q}amazontrust.com${local.q}",
    "0 issue ${local.q}awstrust.com${local.q}",
    "0 issue ${local.q}amazonaws.com${local.q}",
    "0 issue ${local.q}pki.goog${local.q}",
    "0 issue ${local.q}sectigo.com${local.q}",
    "0 issue ${local.q}letsencrypt.org${local.q}",
  ]

  // ACM checks CAA on the name it validates. These names got an explicit CAA set while a wildcard CNAME to
  // Vercel (now removed) covered every name without records of its own: the lookup followed it to Vercel's
  // side, where Amazon is not authorized (CAA_ERROR). www has its CAA in gate_records below.
  caa_hosts = {
    for h in ["staging", "preview", "origin", "auth"] :
    "caa_${h}" => { name = h, type = "CAA", ttl = 3600, records = local.caa_values }
  }

  records = {
    // Before cutover the apex still answers with Vercel's anycast address; edge_records replaces it.
    apex_a = { name = "@", type = "A", ttl = 60, records = ["76.76.21.21"] }

    google_verify = { name = "@", type = "TXT", ttl = 300, records = ["google-site-verification=TEyp0as9jWroCkGRKsdW6g0nDAKt7uX-Fe5lvTub3sg"] }
    caa           = { name = "@", type = "CAA", ttl = 3600, records = local.caa_values }

    // Resend email (removed when SES replaces it)
    resend_spf  = { name = "send", type = "TXT", ttl = 3600, records = ["v=spf1 include:amazonses.com ~all"] }
    resend_mx   = { name = "send", type = "MX", ttl = 3600, records = ["10 feedback-smtp.us-east-1.amazonses.com"] }
    resend_dkim = { name = "resend._domainkey", type = "TXT", ttl = 3600, records = ["p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCj/SmP4zy69tFI0VoTqjb3spfRNwsEny7tYnwLxmbNZVaxkU193gsakGytqkvf9tadmPy3mkkxIlWtXO9bXq+laUhHjJ39lZYTd6cz8eRYFGryGsUcGRItAl0x01uX3UDIASufAwyx/UyJxpfJ92An/Sb0q2vHQXuHkWRxBF6YdwIDAQAB"] }
  }
}

// Apex and www as aliases to the distribution, from cutover on. The apex A entry keeps the key apex_a on purpose:
// Terraform then changes the existing record in place (one atomic Route 53 change), where a new resource would fail
// with "record already exists" or race the delete of the old one.
locals {
  edge_records = {
    for pair in setproduct(["@", "www"], ["A", "AAAA"]) :
    "${pair[0] == "@" ? "apex" : pair[0]}_${lower(pair[1])}" => {
      name  = pair[0]
      type  = pair[1]
      alias = { name = module.cloudfront.domain_name, zone_id = module.cloudfront.hosted_zone_id }
    }
    if var.cutover
  }
}

module "dns" {
  source  = "../../modules/dns"
  domain  = var.domain
  comment = "TravalBee public zone (Terraform)"
  records = merge(local.records, local.caa_hosts, local.edge_records)

  // www was a CNAME to Vercel. It becomes a CAA record in one atomic change (see the moved block below), which
  // lets ACM validate www; the CloudFront certificate waits for it.
  gate_records = {
    www = { name = "www", type = "CAA", ttl = 3600, records = local.caa_values }
  }
}

// Same Route 53 record, new resource address and type: without this Terraform would delete the CNAME and create the
// CAA independently, and Route 53 refuses a CAA on a name that still has a CNAME.
moved {
  from = module.dns.aws_route53_record.this["www"]
  to   = module.dns.aws_route53_record.gate["www"]
}

// CloudFront certificate (us-east-1). Changing the names replaces it: the new one is issued and put on the
// distribution before the old one is deleted (create_before_destroy in the module). The www name is read from the
// dns module's gate output so that ACM is asked only after the Vercel CNAME is gone.
module "cert_cloudfront" {
  source                    = "../../modules/acm-certificate"
  providers                 = { aws = aws.us_east_1 }
  domain_name               = var.domain
  subject_alternative_names = ["preview.${var.domain}", "staging.${var.domain}", module.dns.gate_record_names["www"]]
  zone_id                   = module.dns.zone_id
}

// ALB origin certificate (us-east-2): CloudFront reaches the ALB on this name.
module "cert_origin" {
  source      = "../../modules/acm-certificate"
  domain_name = "origin.${var.domain}"
  zone_id     = module.dns.zone_id
}

// The same host names again as an ALB certificate (us-east-2). CloudFront forwards the viewer's Host header
// to the origin, and AWS then requires the origin's certificate to match that host, so the ALB must also
// present staging.<domain> and the others, not only origin.<domain>. ACM's DNS validation CNAMEs are the
// same in every Region, so this certificate reuses the records cert_cloudfront already created.
// No www here: CloudFront redirects it at the edge, so the ALB never sees that Host.
module "cert_viewer_hosts" {
  source                    = "../../modules/acm-certificate"
  domain_name               = var.domain
  subject_alternative_names = ["preview.${var.domain}", "staging.${var.domain}"]
  zone_id                   = module.dns.zone_id
  create_validation_records = false
  depends_on                = [module.cert_cloudfront]
}

// Certificate for the Cognito custom domain. Cognito serves it through its own CloudFront distribution, so
// it must be in us-east-1. Its CAA lookup needs the explicit CAA record for auth (caa_hosts above).
module "cert_auth" {
  source      = "../../modules/acm-certificate"
  providers   = { aws = aws.us_east_1 }
  domain_name = local.auth_domain
  zone_id     = module.dns.zone_id
}

module "ses" {
  source          = "../../modules/ses-domain"
  domain          = var.domain
  zone_id         = module.dns.zone_id
  alarm_topic_arn = module.observability.alarms_topic_arn
}

module "network" {
  source      = "../../modules/network"
  name_prefix = local.project
  cidr        = "10.20.0.0/16"
  app_port    = 3000 // Dockerfile EXPOSE
}

module "ecr" {
  source = "../../modules/ecr"
  name   = local.project
}

// App secrets in SSM Parameter Store under /travalbee/prod/*; the owner fills in real values (see the module).
module "secrets" {
  source                = "../../modules/secrets"
  path_prefix           = "/travalbee/prod"
  cognito_client_secret = module.cognito.client_secret
}

// Sign-in. Production pool: Google redirects through auth.<domain>; the app is the prod and staging hosts.
// The Google OAuth client is set afterwards with
// scripts/set-google-idp.ps1 (see docs/aws-infra-requirements.md).
module "cognito" {
  source           = "../../modules/cognito"
  name             = local.project
  callback_urls    = ["https://${var.domain}/api/auth/callback", "https://staging.${var.domain}/api/auth/callback"]
  logout_urls      = ["https://${var.domain}/", "https://staging.${var.domain}/"]
  custom_domain    = local.auth_domain
  certificate_arn  = module.cert_auth.arn
  zone_id          = module.dns.zone_id
  ses_identity_arn = module.ses.identity_arn
  alarm_topic_arn  = module.observability.alarms_topic_arn
}

// Developer pool for http://localhost:3000, with a Cognito prefix domain (no certificate, no DNS). Keeps localhost
// out of the production pool.
module "cognito_dev" {
  source           = "../../modules/cognito"
  name             = "${local.project}-dev"
  callback_urls    = ["http://localhost:3000/api/auth/callback"]
  logout_urls      = ["http://localhost:3000/"]
  ses_identity_arn = module.ses.identity_arn
  alarm_topic_arn  = module.observability.alarms_topic_arn
}

// No GitHub OIDC provider existed in the account (checked with `aws iam list-open-id-connect-providers`
// on 2026-12-14). If another OpsisX stack adds one later, set create_provider = false.
module "github_oidc" {
  source          = "../../modules/github-oidc"
  name            = "${local.project}-github-deploy"
  repo            = "RomaanR/travel-planner-v2"
  branch          = "main"
  create_provider = true
}

module "alb" {
  source               = "../../modules/alb"
  name                 = "${local.project}-alb"
  vpc_id               = module.network.vpc_id
  subnet_ids           = module.network.public_subnet_ids
  security_group_id    = module.network.alb_sg_id
  certificate_arn      = module.cert_origin.arn
  origin_verify_values = var.origin_verify_previous == null ? [module.secrets.origin_verify_value] : [module.secrets.origin_verify_value, var.origin_verify_previous]
  app_port             = 3000
  zone_id              = module.dns.zone_id
  origin_domain        = "origin.${var.domain}"
  deletion_protection  = var.cutover
  // Chosen by SNI for requests that arrive with a viewer Host (staging.<domain>, ...), see cert_viewer_hosts.
  additional_certificate_arns = [module.cert_viewer_hosts.arn]
}

// Starts with no tasks (no image exists yet). At cutover: push an image, set cutover = true and the
// service's desired count (both are needed), and let the deploy role roll out revisions.
// Secrets left out of the task: ORIGIN_VERIFY (CloudFront and the ALB only), the Google OAuth pair (only
// scripts/set-google-idp.ps1 reads it) and the two unused CLERK_* parameters. Those parameters still exist
// because earlier task definition revisions reference them (a task cannot start without them); remove them from
// modules/secrets in a later change, once a deploy has rolled out a revision without them.
// min_capacity = 1 saves cost at launch: the site is down while a failed task is replaced. Raise to 2 for failover.
module "ecs_service" {
  source                   = "../../modules/ecs-service"
  name                     = local.project
  repository_url           = module.ecr.repository_url
  repository_arn           = module.ecr.repository_arn
  subnet_ids               = module.network.public_subnet_ids
  security_group_id        = module.network.task_sg_id
  target_group_arn         = module.alb.target_group_arn
  desired_count            = 0
  cutover                  = var.cutover
  min_capacity             = 1
  secrets                  = { for k, arn in module.secrets.parameter_arns : k => arn if !contains(["ORIGIN_VERIFY", "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "CLERK_SECRET_KEY", "CLERK_WEBHOOK_SECRET"], k) }
  secrets_read_policy_json = module.secrets.read_policy_json
  ses_identity_arn         = module.ses.identity_arn
  cognito_user_pool_arn    = module.cognito.user_pool_arn

  // TEMPORARY: Bedrock is blocked by a billing problem on the AWS payer account (INVALID_PAYMENT_INSTRUMENT),
  // so the app calls the direct Anthropic API with the ANTHROPIC_API_KEY secret. Once billing is fixed set
  // this back to "bedrock" (or remove the line): no code change, the Bedrock IAM policy is still in place.
  llm_provider = "anthropic"

  // Non-secret configuration; everything else uses the app's defaults.
  environment = {
    NEXT_PUBLIC_APP_URL = "https://${var.domain}"
    EMAIL_FROM          = "support@${var.domain}"
    SUPPORT_EMAIL_TO    = "contact@opsisx.com"

    // Cognito sign-in (the client secret arrives through secrets). AUTH_ALLOWED_HOSTS bounds the Host header the
    // app trusts when it builds redirect URIs and checks Origin.
    COGNITO_REGION       = "us-east-2"
    COGNITO_USER_POOL_ID = module.cognito.user_pool_id
    COGNITO_CLIENT_ID    = module.cognito.client_id
    COGNITO_DOMAIN       = local.auth_domain
    AUTH_ALLOWED_HOSTS   = "${var.domain},staging.${var.domain}"
  }

  // Ordering (the listener rule must exist before ECS attaches the target group) is carried by the
  // alb module's target_group_arn output (output-level depends_on). A module-level depends_on here would
  // defer every data source in the module whenever the ALB has any pending change, which showed up as
  // a task definition replacement and IAM policy rewrites in the plan.
}

// Web ACL for CloudFront. Scope CLOUDFRONT exists only in us-east-1.
module "waf" {
  source    = "../../modules/waf"
  providers = { aws = aws.us_east_1 }
  name      = "${local.project}-cloudfront"
}

// Before cutover the distribution serves only staging.<domain>. At cutover (cutover = true) the apex and www join
// the aliases (both are on the certificate) and get their alias records through the dns module (edge_records);
// www only ever redirects to the apex (the module's viewer-request function).
module "cloudfront" {
  source              = "../../modules/cloudfront"
  name                = local.project
  origin_domain       = "origin.${var.domain}"
  origin_verify_value = module.secrets.origin_verify_value
  certificate_arn     = module.cert_cloudfront.arn
  aliases             = var.cutover ? [var.domain, "www.${var.domain}", "staging.${var.domain}"] : ["staging.${var.domain}"]
  alias_record_names  = ["staging.${var.domain}"]
  zone_id             = module.dns.zone_id
  web_acl_arn         = module.waf.web_acl_arn
  // CloudFront bills per Region group. PriceClass_100 (North America, Europe) is the cheapest;
  // viewers elsewhere are still served, only from a farther edge. Change if Asia matters.
  price_class = "PriceClass_100"
}

// Alarms for the app, ECS and ALB. CloudFront alarms are not possible (see the module). The no-healthy-target
// alarm is off until cutover, while the service has no tasks.
module "observability" {
  source                    = "../../modules/observability"
  name                      = local.project
  alert_email               = var.alert_email
  log_group_name            = module.ecs_service.log_group_name
  cluster_name              = module.ecs_service.cluster_name
  service_name              = module.ecs_service.service_name
  alb_arn_suffix            = module.alb.alb_arn_suffix
  target_group_arn_suffix   = module.alb.target_group_arn_suffix
  alarm_on_no_running_tasks = var.cutover
}

// EventBridge Scheduler -> Lambda invoker -> the app's /api/cron/* endpoints. Before cutover the schedules exist but
// are DISABLED and the base URL is staging (no tasks run there); at cutover they fire against the apex.
module "cron_scheduler" {
  source                = "../../modules/cron-scheduler"
  name                  = local.project
  base_url              = var.cutover ? "https://${var.domain}" : "https://staging.${var.domain}"
  secret_parameter_arn  = module.secrets.parameter_arns["CRON_SECRET"]
  alarm_topic_arn       = module.observability.alarms_topic_arn
  schedules_enabled     = var.cutover
  alarm_on_cron_missing = var.cutover
}

// Adopt the resources created by hand in S0. The two ACM imports are gone: both imported
// certificates ended FAILED (CAA_ERROR) and were replaced by Terraform-created ones.
import {
  to = module.ses.aws_sesv2_email_identity.this
  id = "travalbee.com"
}

output "name_servers" {
  description = "Set these four name servers at the registrar (Name.com) to delegate the domain."
  value       = module.dns.name_servers
}

output "zone_id" {
  value = module.dns.zone_id
}

output "vpc_id" {
  value = module.network.vpc_id
}

output "public_subnet_ids" {
  value = module.network.public_subnet_ids
}

output "alb_sg_id" {
  value = module.network.alb_sg_id
}

output "task_sg_id" {
  value = module.network.task_sg_id
}

output "secret_parameter_arns" {
  description = "Secret name -> SSM parameter ARN, for the ECS task definition."
  value       = module.secrets.parameter_arns
}

output "github_deploy_role_arn" {
  value = module.github_oidc.role_arn
}

output "ecr_repository_url" {
  value = module.ecr.repository_url
}

output "alb_dns_name" {
  value = module.alb.alb_dns_name
}

output "ecs_cluster_name" {
  value = module.ecs_service.cluster_name
}

output "ecs_service_name" {
  value = module.ecs_service.service_name
}

output "cloudfront_distribution_id" {
  value = module.cloudfront.distribution_id
}

output "cloudfront_domain_name" {
  value = module.cloudfront.domain_name
}

output "waf_web_acl_arn" {
  value = module.waf.web_acl_arn
}

output "alarms_topic_arn" {
  value = module.observability.alarms_topic_arn
}

output "cron_invoker_function_name" {
  value = module.cron_scheduler.function_name
}

output "cognito_user_pool_id" {
  value = module.cognito.user_pool_id
}

output "cognito_client_id" {
  value = module.cognito.client_id
}

output "cognito_domain" {
  value = module.cognito.domain
}

output "cognito_dev_user_pool_id" {
  value = module.cognito_dev.user_pool_id
}

output "cognito_dev_client_id" {
  value = module.cognito_dev.client_id
}

output "cognito_dev_domain" {
  description = "Hostname of the dev pool's prefix domain."
  value       = module.cognito_dev.domain
}

// For .env.local only: terraform output -raw cognito_dev_client_secret
output "cognito_dev_client_secret" {
  value     = module.cognito_dev.client_secret
  sensitive = true
}

output "staging_url" {
  value = "https://staging.${var.domain}"
}
