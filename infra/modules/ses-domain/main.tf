// SES v2 domain identity with Easy DKIM, and the three DKIM CNAME records in Route 53.
// Production-access (leaving the sandbox) is an account setting requested in the console
// or CLI; it is not a Terraform resource.

variable "domain" {
  type = string
}

variable "zone_id" {
  type = string
}

resource "aws_sesv2_email_identity" "this" {
  email_identity = var.domain

  dkim_signing_attributes {
    next_signing_key_length = "RSA_2048_BIT"
  }
}

resource "aws_route53_record" "dkim" {
  count = 3

  zone_id = var.zone_id
  name    = "${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[count.index]}._domainkey.${var.domain}"
  type    = "CNAME"
  ttl     = 300
  records = ["${aws_sesv2_email_identity.this.dkim_signing_attributes[0].tokens[count.index]}.dkim.amazonses.com"]
}

output "identity_arn" {
  value = aws_sesv2_email_identity.this.arn
}
