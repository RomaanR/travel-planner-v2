// S0 bootstrap: state bucket plus account-level guard rails, composed from modules.
// The account is shared with other OpsisX products, so everything carries the
// Project=travalbee tag and a travalbee- name prefix.

data "aws_caller_identity" "current" {}

locals {
  project    = "travalbee"
  account_id = data.aws_caller_identity.current.account_id
  tags = {
    Project   = local.project
    Env       = "prod"
    Owner     = "opsisx"
    ManagedBy = "terraform"
  }
}

module "state_backend" {
  source = "../modules/state-backend"
  name   = "${local.project}-tfstate-${local.account_id}"
}

module "audit" {
  source      = "../modules/audit"
  name_prefix = local.project
  region      = var.region
}

module "cost_guardrails" {
  source             = "../modules/cost-guardrails"
  name_prefix        = local.project
  alert_email        = var.alert_email
  monthly_budget_usd = var.monthly_budget_usd
  cost_tag_value     = local.project
}
