// SES v2 domain identity with Easy DKIM, and the three DKIM CNAME records in Route 53.
// Production-access (leaving the sandbox) is an account setting requested in the console
// or CLI; it is not a Terraform resource.
//
// Also: a custom MAIL FROM domain (mail.<domain>: MX + SPF TXT) so SPF aligns with the From domain for DMARC,
// a DMARC record at _dmarc.<domain>, and bounce/complaint alarms. The Resend records on send.<domain> are not
// touched. DMARC starts at p=none with no rua/ruf address (no personal data in a report mailbox); tighten to
// quarantine/reject once real mail shows DKIM and SPF passing.
//
// The Reputation metrics are account-wide per Region (SES publishes them with no dimension), so a bounce spike from
// another product in the shared account also fires these alarms; that is wanted, one bad sender puts SES
// access at risk for all of them.

variable "domain" {
  type = string
}

variable "zone_id" {
  type = string
}

variable "mail_from_subdomain" {
  description = "Label of the custom MAIL FROM domain under the identity, e.g. mail gives mail.travalbee.com."
  type        = string
  default     = "mail"
}

variable "dmarc_record" {
  description = "Value of the _dmarc TXT record. Add no rua/ruf address unless a mailbox for the reports exists."
  type        = string
  default     = "v=DMARC1; p=none;"
}

variable "alarm_topic_arn" {
  description = "SNS topic for the bounce and complaint alarms (same Region as the SES identity). null: no alarms."
  type        = string
  default     = null
}

variable "bounce_rate_threshold" {
  description = "Alarm at this bounce rate (fraction). SES puts an account under review at 0.05 and pauses it at 0.10."
  type        = number
  default     = 0.04
}

variable "complaint_rate_threshold" {
  description = "Alarm at this complaint rate (fraction). SES puts an account under review at 0.001 and pauses it at 0.005."
  type        = number
  default     = 0.0005
}

data "aws_region" "current" {}

locals {
  mail_from_domain = "${var.mail_from_subdomain}.${var.domain}"

  alarms = var.alarm_topic_arn == null ? {} : {
    bounce    = { metric = "Reputation.BounceRate", threshold = var.bounce_rate_threshold }
    complaint = { metric = "Reputation.ComplaintRate", threshold = var.complaint_rate_threshold }
  }
}

resource "aws_sesv2_email_identity" "this" {
  email_identity = var.domain

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_route53_record" "dkim" {
  count = 3

  zone_id = var.zone_id
  name    = "${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.domain}"
  type    = "CNAME"
  ttl     = 300
  records = ["${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

resource "aws_sesv2_email_identity_mail_from_attributes" "this" {
  email_identity         = aws_sesv2_email_identity.this.email_identity
  mail_from_domain       = local.mail_from_domain
  behavior_on_mx_failure = "USE_DEFAULT_VALUE" // fall back to amazonses.com rather than reject mail
}

resource "aws_route53_record" "mail_from_mx" {
  zone_id = var.zone_id
  name    = local.mail_from_domain
  type    = "MX"
  ttl     = 300
  records = ["10 feedback-smtp.${data.aws_region.current.region}.amazonses.com"]
}

resource "aws_route53_record" "mail_from_spf" {
  zone_id = var.zone_id
  name    = local.mail_from_domain
  type    = "TXT"
  ttl     = 300
  records = ["v=spf1 include:amazonses.com ~all"]
}

resource "aws_route53_record" "dmarc" {
  zone_id = var.zone_id
  name    = "_dmarc.${var.domain}"
  type    = "TXT"
  ttl     = 300
  records = [var.dmarc_record]
}

resource "aws_cloudwatch_metric_alarm" "reputation" {
  for_each = local.alarms

  alarm_name          = "${split(".", var.domain)[0]}-ses-${each.key}-rate"
  alarm_description   = "SES ${each.key} rate (account-wide, this Region) reached ${each.value.threshold}. Review recipients before SES pauses sending."
  namespace           = "AWS/SES"
  metric_name         = each.value.metric
  statistic           = "Maximum"
  period              = 3600
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

output "identity_arn" {
  value = aws_sesv2_email_identity.this.arn
}
