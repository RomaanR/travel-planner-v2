variable "region" {
  description = "Home region. The org SCP allows workloads only in us-east-2 (us-east-1 is global services only)."
  type        = string
  default     = "us-east-2"
}

variable "alert_email" {
  description = "Mailbox for budget and cost-anomaly alerts. Pass with -var or a gitignored tfvars file; never commit it."
  type        = string
}

variable "monthly_budget_usd" {
  description = "Monthly TravalBee budget (recommended size in the migration plan, section 3.11)."
  type        = number
  default     = 79
}
