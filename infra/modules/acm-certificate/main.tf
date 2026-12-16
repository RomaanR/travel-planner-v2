// ACM certificate with DNS validation records created in a Route 53 zone.
// The provider decides the region: CloudFront certificates must come from us-east-1,
// ALB certificates from the ALB's region. Pass the right provider from the root.
//
// The validation resource waits for ISSUED, so the zone must be delegated to Route 53
// before the first apply. A certificate that ends FAILED cannot be revalidated: replace it
// (terraform apply -replace=<address>); create_before_destroy keeps the old one until then.
//
// ACM's validation CNAME for a name is the same in every Region, so a second certificate for names that
// already have their records (same account) can set create_validation_records = false and reuse them. Do
// not do that for the first certificate for a name, and note that deleting the records breaks renewal of both.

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

variable "create_validation_records" {
  description = "Create the DNS validation records. False when another certificate in the same zone already owns them."
  type        = bool
  default     = true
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
  for_each = var.create_validation_records ? {
    for o in aws_acm_certificate.this.domain_validation_options : o.domain_name => {
      name   = o.resource_record_name
      type   = o.resource_record_type
      record = o.resource_record_value
    }
  } : {}

  zone_id         = var.zone_id
  name            = each.value.name
  type            = each.value.type
  ttl             = 300
  records         = [each.value.record]
  allow_overwrite = true

  // A certificate replacement (new names) makes name and type unknown at plan time, which would replace these
  // records although ACM's CNAME for a name never changes. Under create_before_destroy (inherited here from
  // certificates that depend on this module) the replacement upserts the record and then deletes it again with the
  // old object, and renewal silently breaks. Ignoring the two keeps it an in-place update.
  lifecycle {
    ignore_changes = [name, type]
  }
}

resource "aws_acm_certificate_validation" "this" {
  certificate_arn         = aws_acm_certificate.this.arn
  validation_record_fqdns = var.create_validation_records ? [for r in aws_route53_record.validation : r.fqdn] : null

  timeouts {
    create = "20m"
  }
}

// Only usable once the certificate is ISSUED.
output "arn" {
  value = aws_acm_certificate_validation.this.certificate_arn
}
