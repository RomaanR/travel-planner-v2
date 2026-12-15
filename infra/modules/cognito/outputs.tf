output "user_pool_id" {
  value = aws_cognito_user_pool.this.id
}

output "user_pool_arn" {
  value = aws_cognito_user_pool.this.arn
}

output "client_id" {
  value = aws_cognito_user_pool_client.app.id
}

// Also stored in Terraform state by the provider (documented exception, docs/aws-infra-requirements.md).
output "client_secret" {
  value     = aws_cognito_user_pool_client.app.client_secret
  sensitive = true
}

output "domain" {
  description = "Hostname the app uses for /oauth2/*: the custom domain, or <prefix>.auth.<region>.amazoncognito.com."
  value       = var.custom_domain != null ? var.custom_domain : "${aws_cognito_user_pool_domain.this.domain}.auth.${data.aws_region.current.region}.amazoncognito.com"
}

// Target of the Route 53 alias for the custom domain; null for a prefix domain.
output "cloudfront_domain" {
  value = var.custom_domain != null ? aws_cognito_user_pool_domain.this.cloudfront_distribution : null
}

output "cloudfront_zone_id" {
  value = var.custom_domain != null ? aws_cognito_user_pool_domain.this.cloudfront_distribution_zone_id : null
}

output "presignup_function_name" {
  value = aws_lambda_function.presignup.function_name
}
