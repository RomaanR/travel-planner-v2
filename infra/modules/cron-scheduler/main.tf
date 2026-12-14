// Scheduled jobs: EventBridge Scheduler -> Lambda "invoker" -> GET <base_url>/api/cron/<job> with the CRON_SECRET
// bearer token (spec: docs/aws-cron-schedules.md). Scheduler cannot call an HTTPS endpoint itself.
//
// - The Lambda runs outside a VPC (no NAT needed), arm64, 128 MB. It reads CRON_SECRET from SSM at run time
//   (the value must not pass through Terraform state, see modules/secrets); only the parameter NAME is configured.
// - Retries: one, inside the Lambda, on network error or 5xx. Both the schedule's retry policy and the Lambda's
//   asynchronous-invoke retries are set to 0, otherwise a failing run would be repeated up to 3 more times.
// - Timeout arithmetic (worst case): secret read 3 s + attempt 5 s + backoff 2 s + attempt 5 s = 15 s, so the
//   function timeout is 20 s (src/index.mjs holds the same numbers).
// - Schedules are created DISABLED until schedules_enabled is true (cutover), so nothing calls an app that has
//   no running tasks yet, while the plan stays reviewable.
// - Alarms: any Lambda error; and (once enabled) no cron_news_complete log line for 26 hours. The cleanup job
//   has no absence alarm: its outcome only matters through cache size, and invoker errors already cover a failed call.

variable "name" {
  description = "Prefix for resource names, for example travalbee."
  type        = string
}

variable "base_url" {
  description = "Public URL the jobs call, no trailing slash (CloudFront hostname; the origin only admits CloudFront)."
  type        = string
}

variable "secret_parameter_arn" {
  description = "ARN of the CRON_SECRET SSM SecureString (default aws/ssm key, so no kms grant is needed). The Lambda may read only this."
  type        = string
}

variable "alarm_topic_arn" {
  description = "SNS topic that receives the alarms."
  type        = string
}

variable "schedules_enabled" {
  description = "false: schedules exist but are DISABLED. true (cutover): they fire."
  type        = bool
  default     = false
}

variable "alarm_on_cron_missing" {
  description = "Alarm when no cron_news_complete log line was seen for 26 hours. Leave false until the schedules fire (it would sit in alarm)."
  type        = bool
  default     = false
}

variable "metric_namespace" {
  description = "Namespace of the app's log metric filters (modules/observability)."
  type        = string
  default     = "TravalBee/App"
}

variable "log_retention_days" {
  type    = number
  default = 30
}

data "aws_caller_identity" "current" {}

locals {
  function_name = "${var.name}-cron-invoker"
  account_id    = data.aws_caller_identity.current.account_id
  // SSM parameter name from its ARN (arn:aws:ssm:<region>:<account>:parameter/<name>).
  secret_parameter_name = regex("parameter(/.+)$", var.secret_parameter_arn)[0]

  // job -> schedule expression, evaluated in UTC. The job names are the Lambda's allowlist (src/index.mjs).
  schedules = {
    cleanup = "cron(0 0 * * ? *)"
    news    = "cron(30 5 * * ? *)"
  }
}

// Zip lands under .terraform (gitignored); the test file is not packaged.
data "archive_file" "invoker" {
  type        = "zip"
  source_file = "${path.module}/src/index.mjs"
  output_path = "${path.root}/.terraform/${local.function_name}.zip"
}

// Created here so Lambda does not make an unmanaged group with no retention.
resource "aws_cloudwatch_log_group" "invoker" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
    // No aws:SourceAccount condition: Lambda may not supply that context key when it assumes the role,
    // which would make CreateFunction fail. The role is only usable by this account anyway.
  }
}

resource "aws_iam_role" "invoker" {
  name               = "${local.function_name}-lambda"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
}

data "aws_iam_policy_document" "invoker" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.invoker.arn}:*"]
  }

  statement {
    sid       = "ReadCronSecret"
    actions   = ["ssm:GetParameter"]
    resources = [var.secret_parameter_arn]
  }
}

resource "aws_iam_role_policy" "invoker" {
  name   = local.function_name
  role   = aws_iam_role.invoker.id
  policy = data.aws_iam_policy_document.invoker.json
}

resource "aws_lambda_function" "invoker" {
  function_name    = local.function_name
  role             = aws_iam_role.invoker.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  memory_size      = 128
  timeout          = 20 // see the arithmetic in the header
  filename         = data.archive_file.invoker.output_path
  source_code_hash = data.archive_file.invoker.output_base64sha256

  environment {
    variables = {
      BASE_URL              = var.base_url
      CRON_SECRET_PARAMETER = local.secret_parameter_name // a name, not the secret
    }
  }

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.invoker.name
  }

  // The role policy must exist before the first invoke; the log group is referenced above.
  depends_on = [aws_iam_role_policy.invoker]
}

// Scheduler invokes Lambda asynchronously, which would retry a failed run twice more by default.
resource "aws_lambda_function_event_invoke_config" "invoker" {
  function_name          = aws_lambda_function.invoker.function_name
  maximum_retry_attempts = 0
}

resource "aws_scheduler_schedule_group" "this" {
  name = var.name
}

data "aws_iam_policy_document" "scheduler_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "${var.name}-cron-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_trust.json
}

data "aws_iam_policy_document" "scheduler" {
  statement {
    sid       = "InvokeCronInvoker"
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.invoker.arn]
  }
}

resource "aws_iam_role_policy" "scheduler" {
  name   = "${var.name}-cron-scheduler"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.scheduler.json
}

resource "aws_scheduler_schedule" "job" {
  for_each = local.schedules

  name                         = "${var.name}-cron-${each.key}"
  group_name                   = aws_scheduler_schedule_group.this.name
  schedule_expression          = each.value
  schedule_expression_timezone = "UTC"
  state                        = var.schedules_enabled ? "ENABLED" : "DISABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.invoker.arn
    role_arn = aws_iam_role.scheduler.arn
    input    = jsonencode({ job = each.key })

    retry_policy {
      maximum_retry_attempts = 0 // the Lambda does the one retry
    }
  }

  depends_on = [aws_iam_role_policy.scheduler]
}

resource "aws_cloudwatch_metric_alarm" "errors" {
  alarm_name          = "${local.function_name}-errors"
  alarm_description   = "A cron call failed (non-202 answer or network error after one retry): at least 1 in 5 min."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.invoker.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

// Absence alarm: the metric comes from the observability module's cron_news_complete filter. Breaching on missing
// data is what makes silence alarm, hence the gate.
resource "aws_cloudwatch_metric_alarm" "news_missing" {
  count = var.alarm_on_cron_missing ? 1 : 0

  alarm_name          = "${var.name}-cron-news-missing"
  alarm_description   = "No cron_news_complete log line for 26 hours: the news ingest did not run or did not finish."
  namespace           = var.metric_namespace
  metric_name         = "cron_news_complete"
  statistic           = "Sum"
  period              = 3600
  evaluation_periods  = 26
  datapoints_to_alarm = 26
  threshold           = 1
  comparison_operator = "LessThanThreshold"
  treat_missing_data  = "breaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
}

output "function_name" {
  value = aws_lambda_function.invoker.function_name
}

output "function_arn" {
  value = aws_lambda_function.invoker.arn
}
