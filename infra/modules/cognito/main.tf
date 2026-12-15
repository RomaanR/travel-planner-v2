// Amazon Cognito user pool for TravalBee sign-in (replaces Clerk). Design: docs/COGNITO_MIGRATION_PLAN.md.
//
// - Email + password accounts (the app's own forms call Cognito from the server) and Google sign-in (browser
//   redirect through the hosted domain). One confidential app client; only our server holds its secret.
// - A Pre sign-up Lambda links a first Google sign-in to an existing native account with the same verified
//   email, deletes unconfirmed squatters and refuses native sign-ups for Google-first emails
//   (lambda/pre-signup/index.mjs; unit tests: node --test lambda/pre-signup/index.test.mjs).
// - Verification and reset emails go out through SES (DEVELOPER mode), not Cognito's 50-a-day default sender.
// - The Google OAuth client id/secret are NOT in Terraform: the identity provider is created with placeholders
//   and ignore_changes; scripts/set-google-idp.ps1 writes the real values from SSM.
// - The app client secret IS in Terraform state (the provider stores it); the root writes it to SSM from the
//   output. See the documented exception in docs/aws-infra-requirements.md.
// - The pool must live in the same Region as the SES identity. deletion_protection = ACTIVE: to destroy the
//   pool, set it to INACTIVE and apply first. The email schema cannot change after creation (replaces the pool).

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  function_name = "${var.name}-cognito-presignup"
  // Cognito prefix domains cannot contain "aws", "amazon" or "cognito"; they are unique per Region.
  domain = var.custom_domain != null ? var.custom_domain : "${var.name}-auth"
}

// ---------------------------------------------------------------- Pre sign-up Lambda

// Zip lands under .terraform (gitignored); the test file is not packaged. LF endings are pinned in .gitattributes.
data "archive_file" "presignup" {
  type        = "zip"
  source_file = "${path.module}/lambda/pre-signup/index.mjs"
  output_path = "${path.root}/.terraform/${local.function_name}.zip"
}

// Created here so Lambda does not make an unmanaged group with no retention.
resource "aws_cloudwatch_log_group" "presignup" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

data "aws_iam_policy_document" "lambda_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
    // No aws:SourceAccount condition: see modules/cron-scheduler.
  }
}

resource "aws_iam_role" "presignup" {
  name               = "${local.function_name}-lambda"
  assume_role_policy = data.aws_iam_policy_document.lambda_trust.json
  tags               = var.tags
}

// A separate policy resource keeps the dependency chain acyclic: the pool needs the function, the function
// needs the role, and only this policy (not the role) needs the pool ARN.
data "aws_iam_policy_document" "presignup" {
  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.presignup.arn}:*"]
  }

  statement {
    sid       = "ManageUsersInThisPool"
    actions   = ["cognito-idp:ListUsers", "cognito-idp:AdminLinkProviderForUser", "cognito-idp:AdminDeleteUser"]
    resources = [aws_cognito_user_pool.this.arn]
  }
}

resource "aws_iam_role_policy" "presignup" {
  name   = local.function_name
  role   = aws_iam_role.presignup.id
  policy = data.aws_iam_policy_document.presignup.json
}

resource "aws_lambda_function" "presignup" {
  function_name    = local.function_name
  role             = aws_iam_role.presignup.arn
  runtime          = "nodejs22.x"
  architectures    = ["arm64"]
  handler          = "index.handler"
  memory_size      = 256 // cold start with the dynamic SDK import must stay well under Cognito's 5 s trigger limit
  timeout          = 10  // Cognito itself allows a trigger 5 s; this only bounds a hung call
  filename         = data.archive_file.presignup.output_path
  source_code_hash = data.archive_file.presignup.output_base64sha256
  tags             = var.tags

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.presignup.name
  }
}

resource "aws_lambda_permission" "cognito" {
  statement_id  = "AllowCognitoInvoke"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.presignup.function_name
  principal     = "cognito-idp.amazonaws.com"
  source_arn    = aws_cognito_user_pool.this.arn
}

// ---------------------------------------------------------------- User pool

resource "aws_cognito_user_pool" "this" {
  name                = var.name
  user_pool_tier      = "ESSENTIALS" // free under 10k MAU; threat protection (PLUS) is not wanted
  deletion_protection = "ACTIVE"
  mfa_configuration   = "OFF"

  username_attributes      = ["email"]
  auto_verified_attributes = ["email"]

  username_configuration {
    case_sensitive = false
  }

  // Required and mutable: Cognito refreshes the mapped attributes (email) on every federated sign-in, and an
  // immutable attribute can make repeat Google sign-ins fail. The app exposes no attribute updates, so users
  // still cannot change their email. The mutable flag cannot change after creation (it replaces the pool).
  // The constraints are the standard attribute's defaults; stating them avoids a perpetual diff.
  schema {
    name                = "email"
    attribute_data_type = "String"
    required            = true
    mutable             = true

    string_attribute_constraints {
      min_length = 0
      max_length = 2048
    }
  }

  password_policy {
    minimum_length                   = 10
    require_lowercase                = true
    require_uppercase                = true
    require_numbers                  = true
    require_symbols                  = false // length over composition
    temporary_password_validity_days = 7
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }

  email_configuration {
    email_sending_account  = "DEVELOPER"
    source_arn             = var.ses_identity_arn
    from_email_address     = var.from_address
    reply_to_email_address = var.reply_to
  }

  // The same template serves sign-up confirmation and password reset, so it must not tell them apart.
  verification_message_template {
    default_email_option = "CONFIRM_WITH_CODE"
    email_subject        = "Your TravalBee verification code"
    email_message        = "<p style=\"font-family:Georgia,serif;font-size:16px;color:#0A0A0A\">Your TravalBee verification code is <strong>{####}</strong></p><p style=\"font-family:Arial,sans-serif;font-size:13px;color:#6B6B6B\">If you did not ask for this code, you can ignore this email.</p>"
  }

  lambda_config {
    pre_sign_up = aws_lambda_function.presignup.arn
  }

  tags = var.tags
}

// Google identity provider. The real client id and secret are set by scripts/set-google-idp.ps1 (they stay out
// of state); ignore_changes keeps Terraform from putting the placeholders back.
resource "aws_cognito_identity_provider" "google" {
  user_pool_id  = aws_cognito_user_pool.this.id
  provider_name = "Google"
  provider_type = "Google"

  provider_details = {
    client_id        = "PLACEHOLDER-set-by-script"
    client_secret    = "PLACEHOLDER-set-by-script"
    authorize_scopes = "openid email profile"
  }

  attribute_mapping = {
    email          = "email"
    email_verified = "email_verified"
    name           = "name"
    picture        = "picture"
    username       = "sub"
  }

  lifecycle {
    ignore_changes = [provider_details]
  }
}

// Confidential client: only the app's server calls Cognito (every call carries SECRET_HASH), so the browser
// cannot reach SignUp or InitiateAuth around our rate limits, Turnstile and disposable-domain checks.
resource "aws_cognito_user_pool_client" "app" {
  name         = "${var.name}-app"
  user_pool_id = aws_cognito_user_pool.this.id

  generate_secret = true

  // Server to Cognito over TLS, so no SRP in the browser.
  explicit_auth_flows = ["ALLOW_USER_PASSWORD_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"]

  access_token_validity  = 60
  id_token_validity      = 60
  refresh_token_validity = 30
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }

  enable_token_revocation       = true
  prevent_user_existence_errors = "ENABLED"

  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  callback_urls                        = var.callback_urls
  logout_urls                          = var.logout_urls

  // The app always passes identity_provider=Google, so managed login is never shown.
  // VERIFY in staging: InitiateAuth (USER_PASSWORD_AUTH) must still work with only Google listed here. If
  // Cognito refuses it, add "COGNITO" to this list.
  supported_identity_providers = [aws_cognito_identity_provider.google.provider_name]
}

// Hosted domain. A custom domain needs the apex of its parent domain to resolve (an A record) and takes up to
// about 15 minutes; Cognito serves it through its own CloudFront distribution (see the outputs).
resource "aws_cognito_user_pool_domain" "this" {
  domain          = local.domain
  certificate_arn = var.custom_domain != null ? var.certificate_arn : null
  user_pool_id    = aws_cognito_user_pool.this.id
}

// Alias to Cognito's CloudFront distribution (A and AAAA, like the staging record in modules/cloudfront).
resource "aws_route53_record" "domain" {
  for_each = var.custom_domain != null && var.zone_id != null ? toset(["A", "AAAA"]) : toset([])

  zone_id = var.zone_id
  name    = var.custom_domain
  type    = each.value

  alias {
    name                   = aws_cognito_user_pool_domain.this.cloudfront_distribution
    zone_id                = aws_cognito_user_pool_domain.this.cloudfront_distribution_zone_id
    evaluate_target_health = false
  }
}

// ---------------------------------------------------------------- Alarms

resource "aws_cloudwatch_metric_alarm" "errors" {
  alarm_name          = "${local.function_name}-errors"
  alarm_description   = "The Cognito pre sign-up Lambda failed: at least 1 error in 5 min. Expected refusals (ACCOUNT_USES_GOOGLE, ...) are thrown on purpose and count as errors, so a burst can also mean a sign-up spree."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.presignup.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
  tags                = var.tags
}

resource "aws_cloudwatch_metric_alarm" "throttles" {
  alarm_name          = "${local.function_name}-throttles"
  alarm_description   = "The Cognito pre sign-up Lambda was throttled: sign-ups are failing."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = aws_lambda_function.presignup.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [var.alarm_topic_arn]
  ok_actions          = [var.alarm_topic_arn]
  tags                = var.tags
}
