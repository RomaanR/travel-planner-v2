// Alarms for the app: an SNS topic with an email subscription, log metric filters on the app's JSON log
// lines, and CloudWatch alarms on the filters and on the ECS service and ALB metrics.
//
// Not built here, on purpose:
//   - CloudFront alarms. CloudFront metrics live in us-east-1, an alarm can notify only a topic in its own
//     Region, and the organization policy allows only global services in us-east-1 (SNS is not one). The
//     substitutes are the ALB 5xx alarms below and the WAF rule metrics.
//   - A dashboard (billed) and Container Insights (billed per metric, so no RunningTaskCount).
//   - "Shutdown that did not finish" (shutdown_draining without shutdown_complete): a metric filter sees one
//     line at a time and cannot express a missing line.
// The log group belongs to the ecs-service module; it is only referenced here by name.
//
// Cost (estimate): standard alarm about $0.10 a month, custom metric from a filter about $0.30 a month.
// Quotas: 100 metric filters per log group (14 used), 5000 alarms per Region.

variable "name" {
  description = "Prefix for the topic and alarm names, for example travalbee."
  type        = string
}

variable "alert_email" {
  description = "Mailbox for alarm notifications. Never commit it; AWS emails a confirmation link after apply."
  type        = string
  sensitive   = true
}

variable "log_group_name" {
  description = "App log group (owned by the ecs-service module)."
  type        = string
}

variable "metric_namespace" {
  type    = string
  default = "TravalBee/App"
}

variable "cluster_name" {
  description = "ECS cluster name (AWS/ECS dimension)."
  type        = string
}

variable "service_name" {
  description = "ECS service name (AWS/ECS dimension)."
  type        = string
}

variable "alb_arn_suffix" {
  description = "ALB arn_suffix (AWS/ApplicationELB dimension LoadBalancer)."
  type        = string
}

variable "target_group_arn_suffix" {
  description = "Target group arn_suffix (AWS/ApplicationELB dimension TargetGroup)."
  type        = string
}

variable "alarm_on_no_running_tasks" {
  description = "Alarm when the target group has no healthy target. Leave false while the service has no tasks (before cutover)."
  type        = bool
  default     = false
}

data "aws_caller_identity" "current" {}

locals {
  // One row per log metric filter. threshold = null means metric only, no alarm.
  // critical = also notify on recovery (ok_actions).
  // Pattern syntax: strings `$.field = "value"`, numbers `$.field > 0`, combined with &&.
  log_events = {
    app_error                   = { pattern = "{ $.level = \"error\" }", description = "Application errors (level=error)", threshold = 5, period = 300 }
    stripe_webhook_failed       = { pattern = "{ $.where = \"stripe/webhook\" }", description = "Stripe webhook handling failed", threshold = 1, period = 300, critical = true }
    stripe_unlinked_user        = { pattern = "{ $.where = \"billing\" }", description = "Stripe object with no linked user", threshold = 1, period = 300 }
    stripe_dispute              = { pattern = "{ $.name = \"stripe_dispute\" }", description = "Stripe dispute opened or updated", threshold = 1, period = 300 }
    news_feed_failed            = { pattern = "{ $.name = \"cron_news_complete\" && $.failed > 0 }", description = "News ingest finished with failed feeds", threshold = 1, period = 86400 }
    cron_news_complete          = { pattern = "{ $.name = \"cron_news_complete\" }", description = "News ingest finished (metric only; the absence alarm is in modules/cron-scheduler)", threshold = null }
    news_ingest_error           = { pattern = "{ $.where = \"news/ingest\" }", description = "News ingest error lines (metric only)", threshold = null }
    itinerary_failed            = { pattern = "{ $.where = \"itinerary-stream\" }", description = "Itinerary generation failed", threshold = 5, period = 900 }
    support_email_failed        = { pattern = "{ $.name = \"support_email_failed\" }", description = "Support email not delivered", threshold = 1, period = 300 }
    client_ip_missing           = { pattern = "{ $.name = \"client_ip_missing\" }", description = "Request without client IP: CloudFront is misconfigured", threshold = 1, period = 300, critical = true }
    ratelimit_unavailable       = { pattern = "{ $.name = \"ratelimit_unavailable\" }", description = "Rate limiter (Redis) unreachable", threshold = 1, period = 300, critical = true }
    untrusted_client_ip_enabled = { pattern = "{ $.name = \"untrusted_client_ip_enabled\" }", description = "Debug opt-in left on", threshold = 1, period = 300 }
    body_guard_rejected         = { pattern = "{ $.name = \"body_guard_rejected\" }", description = "Oversized or slow request bodies cut off: attack signal at this rate", threshold = 100, period = 300 }
    request_aborted             = { pattern = "{ $.name = \"request_aborted\" }", description = "Clients aborting requests (metric only)", threshold = null }
  }

  log_alarms = { for k, v in local.log_events : k => v if v.threshold != null }
}

// Not encrypted: the AWS-managed SNS key does not let CloudWatch publish, and a customer key is not worth its
// cost for alarm text.
resource "aws_sns_topic" "alarms" {
  name = "${var.name}-alarms"
}

data "aws_iam_policy_document" "alarms" {
  statement {
    sid       = "AllowCloudWatchAlarms"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alarms.arn]
    principals {
      type        = "Service"
      identifiers = ["cloudwatch.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_sns_topic_policy" "alarms" {
  arn    = aws_sns_topic.alarms.arn
  policy = data.aws_iam_policy_document.alarms.json
}

// The recipient must click the confirmation link AWS emails after apply.
resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_cloudwatch_log_metric_filter" "events" {
  for_each = local.log_events

  name           = "${var.name}-${replace(each.key, "_", "-")}"
  log_group_name = var.log_group_name
  pattern        = each.value.pattern

  metric_transformation {
    name      = each.key
    namespace = var.metric_namespace
    value     = "1"
    unit      = "Count"
  }
}

// No data (no matching line) is the normal state, so it must not alarm.
resource "aws_cloudwatch_metric_alarm" "events" {
  for_each = local.log_alarms

  alarm_name          = "${var.name}-${replace(each.key, "_", "-")}"
  alarm_description   = "${each.value.description}: at least ${each.value.threshold} in ${each.value.period / 60} min."
  namespace           = var.metric_namespace
  metric_name         = aws_cloudwatch_log_metric_filter.events[each.key].metric_transformation[0].name
  statistic           = "Sum"
  period              = each.value.period
  evaluation_periods  = 1
  threshold           = each.value.threshold
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = try(each.value.critical, false) ? [aws_sns_topic.alarms.arn] : []
}

// No healthy target: the site is down. Off until the service runs (breaching on missing data would
// otherwise keep it in alarm while desired count is 0).
resource "aws_cloudwatch_metric_alarm" "no_healthy_hosts" {
  count = var.alarm_on_no_running_tasks ? 1 : 0

  alarm_name          = "${var.name}-no-healthy-hosts"
  alarm_description   = "No healthy target in the ALB target group for 2 minutes."
  namespace           = "AWS/ApplicationELB"
  metric_name         = "HealthyHostCount"
  dimensions          = { TargetGroup = var.target_group_arn_suffix, LoadBalancer = var.alb_arn_suffix }
  statistic           = "Minimum"
  period              = 60
  evaluation_periods  = 2
  datapoints_to_alarm = 2
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "ecs_utilisation" {
  for_each = { cpu = "CPUUtilization", memory = "MemoryUtilization" }

  alarm_name          = "${var.name}-ecs-${each.key}-high"
  alarm_description   = "ECS service ${each.key} above 85% for 15 minutes."
  namespace           = "AWS/ECS"
  metric_name         = each.value
  dimensions          = { ClusterName = var.cluster_name, ServiceName = var.service_name }
  statistic           = "Average"
  period              = 300
  evaluation_periods  = 3
  datapoints_to_alarm = 3
  threshold           = 85
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

resource "aws_cloudwatch_metric_alarm" "alb_5xx" {
  for_each = {
    target = { metric = "HTTPCode_Target_5XX_Count", description = "The app returned 5xx" }
    elb    = { metric = "HTTPCode_ELB_5XX_Count", description = "The ALB itself returned 5xx" }
  }

  alarm_name          = "${var.name}-alb-${each.key}-5xx"
  alarm_description   = "${each.value.description}: at least 10 in 5 min."
  namespace           = "AWS/ApplicationELB"
  metric_name         = each.value.metric
  dimensions          = { LoadBalancer = var.alb_arn_suffix }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 10
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
}

output "alarms_topic_arn" {
  value = aws_sns_topic.alarms.arn
}
