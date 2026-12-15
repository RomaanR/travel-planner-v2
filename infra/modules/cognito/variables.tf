variable "name" {
  description = "Prefix for resource names, for example travalbee (prod) or travalbee-dev."
  type        = string
}

variable "callback_urls" {
  description = "OAuth redirect URIs the app client accepts after the Google sign-in (the app's /api/auth/callback)."
  type        = list(string)
}

variable "logout_urls" {
  description = "URLs the app client accepts as logout redirects."
  type        = list(string)
}

variable "custom_domain" {
  description = "Hosted domain, for example auth.travalbee.com. null: use a Cognito prefix domain instead (dev pool). Needs certificate_arn."
  type        = string
  default     = null

  validation {
    condition     = var.custom_domain == null || var.certificate_arn != null
    error_message = "custom_domain needs certificate_arn (an ACM certificate in us-east-1)."
  }
}

variable "certificate_arn" {
  description = "ACM certificate for custom_domain. Must be issued in us-east-1, whatever the pool's Region."
  type        = string
  default     = null
}

variable "zone_id" {
  description = "Route 53 zone that gets the alias records (A, AAAA) for custom_domain. null: create none."
  type        = string
  default     = null
}

variable "ses_identity_arn" {
  description = "SES identity Cognito sends verification emails through. Must be in the pool's Region."
  type        = string
}

variable "from_address" {
  description = "From header of the emails Cognito sends."
  type        = string
  default     = "TravalBee <no-reply@travalbee.com>"
}

variable "reply_to" {
  type    = string
  default = "support@travalbee.com"
}

variable "alarm_topic_arn" {
  description = "SNS topic that receives the Lambda alarms."
  type        = string
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "tags" {
  description = "Extra tags (the provider's default_tags already apply)."
  type        = map(string)
  default     = {}
}
