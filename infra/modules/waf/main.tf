// WAFv2 web ACL for the CloudFront distribution. Scope CLOUDFRONT only exists in us-east-1, so the root
// passes the us-east-1 provider to this module. Default action is allow; the rules below block.
//
// Rules, in evaluation order (lowest priority number first):
//   0   AWS IP reputation list           known bad sources (botnets, scanners)
//   10  rate: /api/events                 backstop for floods; the app allows 60 a minute and drops the rest
//   20  rate: /api/itinerary-stream       each call can cost a model generation
//   22  rate: /api/auth/sign-up           creates accounts and sends a verification email
//   25  rate: /api/auth/                  every other sign-in call (sign-in, codes, resets, session)
//   30  rate: /api/support                sends an email
//   40  rate: all paths                   per-IP ceiling for everything else
//   50  AWS Known Bad Inputs              Log4j and similar exploit strings
//   60  AWS Common rule set               generic web exploits (XSS, LFI/RFI, bad user agents, ...)
//
// Common rule set: SizeRestrictions_BODY is overridden to Count. It blocks bodies over 8 KB, but the save
// action legitimately posts up to 1 MiB (a signed save token) and WAF on CloudFront inspects only the first
// 16 KB of a body anyway. Body size is limited in the app (src/preload/server-preload.cjs), see
// docs/aws-infra-requirements.md. Count keeps the metric so the hits stay visible.
//
// SizeRestrictions_QUERYSTRING is overridden to Count too. It blocks query strings over 2 KB, but Clerk's
// sign-in redirect appends a __clerk_handshake=<JWT> token that is longer than that, so sign-in got a
// CloudFront 403. The other Common rules (SQLi, XSS, bad input) still inspect the query string, and Node's
// header size limit still caps its length.
//
// Every rule publishes CloudWatch metrics and keeps sampled requests. There is no WAF logging to S3 or
// Firehose yet (storage and delivery cost); add it with the observability step.
//
// Rate-based rules count requests per client IP over a 5 minute window (the window every number below is
// written for). A source over the limit is blocked until its rate falls back under it (WAF re-checks about
// every 30 seconds, so blocking starts a little after the limit is crossed). WAF's minimum limit is 10.

variable "name" {
  type = string
}

variable "general_rate_limit" {
  description = "Requests per 5 minutes per IP across all paths. A page load is a few dozen requests (document, chunks, images), so this allows heavy but human browsing."
  type        = number
  default     = 2000
}

variable "stream_rate_limit" {
  description = "Requests per 5 minutes per IP to /api/itinerary-stream. The app allows 5 generations an hour per user and one a day per guest; this only stops floods and shared-IP retries."
  type        = number
  default     = 20
}

variable "support_rate_limit" {
  description = "Requests per 5 minutes per IP to /api/support. A person sends one or two messages; 10 is WAF's minimum."
  type        = number
  default     = 10
}

variable "signup_rate_limit" {
  description = "Requests per 5 minutes per IP to /api/auth/sign-up (each sends an email); 10 is WAF's minimum."
  type        = number
  default     = 10
}

variable "auth_rate_limit" {
  description = "Requests per 5 minutes per IP to /api/auth/. The session check runs on every page load and shared IPs (offices, mobile carriers) add up, so this is far above the sign-up limit; the app has its own per-email limits."
  type        = number
  default     = 300
}

variable "events_rate_limit" {
  description = "Requests per 5 minutes per IP to /api/events (the docs suggest 300)."
  type        = number
  default     = 300
}

locals {
  managed_groups = {
    ip-reputation    = { priority = 0, group = "AWSManagedRulesAmazonIpReputationList", count_rules = [] }
    known-bad-inputs = { priority = 50, group = "AWSManagedRulesKnownBadInputsRuleSet", count_rules = [] }
    common           = { priority = 60, group = "AWSManagedRulesCommonRuleSet", count_rules = ["SizeRestrictions_BODY", "SizeRestrictions_QUERYSTRING"] }
  }

  // path = null counts every request; otherwise only requests whose path starts with it.
  rate_rules = {
    events = { priority = 10, limit = var.events_rate_limit, path = "/api/events" }
    stream = { priority = 20, limit = var.stream_rate_limit, path = "/api/itinerary-stream" }
    signup = { priority = 22, limit = var.signup_rate_limit, path = "/api/auth/sign-up" }
    auth   = { priority = 25, limit = var.auth_rate_limit, path = "/api/auth/" }
    sup    = { priority = 30, limit = var.support_rate_limit, path = "/api/support" }
    all    = { priority = 40, limit = var.general_rate_limit, path = null }
  }
}

resource "aws_wafv2_web_acl" "this" {
  name        = var.name
  description = "TravalBee CloudFront: managed rule groups and per-IP rate limits"
  scope       = "CLOUDFRONT"

  default_action {
    allow {}
  }

  dynamic "rule" {
    for_each = local.managed_groups
    content {
      name     = "${var.name}-${rule.key}"
      priority = rule.value.priority

      override_action {
        none {}
      }

      statement {
        managed_rule_group_statement {
          name        = rule.value.group
          vendor_name = "AWS"

          dynamic "rule_action_override" {
            for_each = rule.value.count_rules
            content {
              name = rule_action_override.value
              action_to_use {
                count {}
              }
            }
          }
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        sampled_requests_enabled   = true
        metric_name                = "${var.name}-${rule.key}"
      }
    }
  }

  dynamic "rule" {
    for_each = local.rate_rules
    content {
      name     = "${var.name}-rate-${rule.key}"
      priority = rule.value.priority

      action {
        block {}
      }

      statement {
        rate_based_statement {
          limit                 = rule.value.limit
          aggregate_key_type    = "IP"
          evaluation_window_sec = 300

          dynamic "scope_down_statement" {
            for_each = rule.value.path == null ? [] : [rule.value.path]
            content {
              byte_match_statement {
                search_string         = scope_down_statement.value
                positional_constraint = "STARTS_WITH"

                field_to_match {
                  uri_path {}
                }

                // Decode first so /api/%65vents cannot dodge the path match, then lowercase.
                text_transformation {
                  priority = 0
                  type     = "URL_DECODE"
                }

                text_transformation {
                  priority = 1
                  type     = "LOWERCASE"
                }
              }
            }
          }
        }
      }

      visibility_config {
        cloudwatch_metrics_enabled = true
        sampled_requests_enabled   = true
        metric_name                = "${var.name}-rate-${rule.key}"
      }
    }
  }

  visibility_config {
    cloudwatch_metrics_enabled = true
    sampled_requests_enabled   = true
    metric_name                = var.name
  }
}

output "web_acl_arn" {
  value = aws_wafv2_web_acl.this.arn
}
