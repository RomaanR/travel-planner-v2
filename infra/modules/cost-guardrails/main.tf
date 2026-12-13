// Cost guard rails: a monthly budget filtered by cost allocation tag, and cost-anomaly
// alerts. The tag (for example Project=travalbee) must be activated in
// Billing > Cost allocation tags; it can take up to 24 h to appear after the first
// tagged resource exists, and until then the budget reports zero.

variable "name_prefix" {
  description = "Prefix for resource names, for example travalbee."
  type        = string
}

variable "alert_email" {
  description = "Mailbox for budget and anomaly alerts."
  type        = string
}

variable "monthly_budget_usd" {
  description = "Monthly budget in USD."
  type        = number
}

variable "cost_tag_key" {
  description = "Cost allocation tag key used to scope the budget."
  type        = string
  default     = "Project"
}

variable "cost_tag_value" {
  description = "Cost allocation tag value used to scope the budget."
  type        = string
}

variable "anomaly_threshold_usd" {
  description = "Minimum total anomaly impact in USD that triggers an alert."
  type        = number
  default     = 10
}

resource "aws_budgets_budget" "monthly" {
  name         = "${var.name_prefix}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "TagKeyValue"
    values = [format("user:%s$%s", var.cost_tag_key, var.cost_tag_value)]
  }

  dynamic "notification" {
    for_each = [80, 100, 120]
    content {
      comparison_operator        = "GREATER_THAN"
      threshold                  = notification.value
      threshold_type             = "PERCENTAGE"
      notification_type          = "ACTUAL"
      subscriber_email_addresses = [var.alert_email]
    }
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

resource "aws_sns_topic" "alerts" {
  name = "${var.name_prefix}-cost-alerts"
}

data "aws_iam_policy_document" "alerts" {
  statement {
    sid       = "AllowCostAnomalyDetection"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
    principals {
      type        = "Service"
      identifiers = ["costalerts.amazonaws.com"]
    }
  }
}

resource "aws_sns_topic_policy" "alerts" {
  arn    = aws_sns_topic.alerts.arn
  policy = data.aws_iam_policy_document.alerts.json
}

// The recipient must click the confirmation link AWS emails after apply.
resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_ce_anomaly_monitor" "services" {
  name              = "${var.name_prefix}-services"
  monitor_type      = "DIMENSIONAL"
  monitor_dimension = "SERVICE"
}

resource "aws_ce_anomaly_subscription" "immediate" {
  name             = "${var.name_prefix}-anomalies"
  frequency        = "IMMEDIATE"
  monitor_arn_list = [aws_ce_anomaly_monitor.services.arn]

  subscriber {
    type    = "SNS"
    address = aws_sns_topic.alerts.arn
  }

  threshold_expression {
    dimension {
      key           = "ANOMALY_TOTAL_IMPACT_ABSOLUTE"
      match_options = ["GREATER_THAN_OR_EQUAL"]
      values        = [tostring(var.anomaly_threshold_usd)]
    }
  }

  depends_on = [aws_sns_topic_policy.alerts]
}

output "alerts_topic_arn" {
  value = aws_sns_topic.alerts.arn
}
