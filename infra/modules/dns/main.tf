// Public Route 53 hosted zone plus a data-driven record set.
// Record names are relative to the zone; "@" means the zone apex.

variable "domain" {
  description = "Zone apex, for example travalbee.com."
  type        = string
}

variable "comment" {
  description = "Zone description."
  type        = string
  default     = "Managed by Terraform"
}

variable "records" {
  description = "Records keyed by a unique label. TXT values are quoted by the AWS provider; CAA values need their own quotes."
  type = map(object({
    name    = string
    type    = string
    ttl     = number
    records = list(string)
  }))
  default = {}
}

resource "aws_route53_zone" "this" {
  name    = var.domain
  comment = var.comment
}

resource "aws_route53_record" "this" {
  for_each = var.records

  zone_id = aws_route53_zone.this.zone_id
  name    = each.value.name == "@" ? var.domain : "${each.value.name}.${var.domain}"
  type    = each.value.type
  ttl     = each.value.ttl
  records = each.value.records
}

output "zone_id" {
  value = aws_route53_zone.this.zone_id
}

output "name_servers" {
  value = aws_route53_zone.this.name_servers
}
