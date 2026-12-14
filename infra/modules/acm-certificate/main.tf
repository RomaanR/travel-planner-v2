// ACM certificate with DNS validation records created in a Route 53 zone.
// The provider decides the region: CloudFront certificates must come from us-east-1,
// ALB certificates from the ALB's region. Pass the right provider from the root.
//
// The validation resource waits for ISSUED, so the zone must be delegated to Route 53
// before the first apply. A certificate that ends FAILED cannot be revalidated: replace it
// (terraform apply -replace=<address>); create_before_destroy keeps the old one until then.

variable "domain_name" {
  type = string
}

variable "subject_alternative_names" {
  type    = list(string)
  default = []
}

variable "zone_id" {
  description = "Route 53 zone that holds the validation records."
  type        = string
}

resource "aws_acm_certificate" "this" {
  domain_name               = var.domain_name
  subject_alternative_names = var.subject_alternative_names
  validation_method         = "DNS"
  key_algorithm             = "RSA_2048"

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_route53_record" "validation" {
  for_each = {
    for o in aws_acm_certificate.this.domain_validation_options : o.domain_name => {
      name   = o.resource_record_name
      type   = o.resource_record_type
      record = o.resource_record_value
    }
  }

  zone_id         = var.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 300
  records         = [each.value.record]
  allow_overwrite = true
}

resource "aws_acm_certificate_validation" "this" {
  certificate_arn         = aws_acm_certificate.this.arn
  validation_record_fqdns = [for r in aws_route53_record.validation : r.fqdn]

  timeouts {
    create = "20m"
  }
}

// Only usable once the certificate is ISSUED.
output "arn" {
  value = aws_acm_certificate_validation.this.certificate_arn
}
