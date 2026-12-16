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
  description = "Records keyed by a unique label. Set ttl and records, or alias (an AWS target; no health evaluation). TXT values are quoted by the AWS provider; CAA values need their own quotes."
  type = map(object({
    name    = string
    type    = string
    ttl     = optional(number)
    records = optional(list(string))
    alias   = optional(object({ name = string, zone_id = string }))
  }))
  default = {}
}

// A second set, for records that something else must be able to wait for (a certificate waiting for the CAA
// record that authorizes it). Kept apart from records, whose aliases may point at a distribution that needs
// that same certificate: in one set that would be a dependency cycle.
variable "gate_records" {
  description = "Records keyed by a unique label. gate_record_names is known only once they have had propagation_wait to spread."
  type = map(object({
    name    = string
    type    = string
    ttl     = number
    records = list(string)
  }))
  default = {}
}

variable "propagation_wait" {
  description = "Wait after creating or renaming a gate record. Must exceed Route 53's propagation (about 60 s) plus the TTL of whatever the name answered before."
  type        = string
  default     = "150s"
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

  dynamic "alias" {
    for_each = each.value.alias == null ? [] : [each.value.alias]
    content {
      name                   = alias.value.name
      zone_id                = alias.value.zone_id
      evaluate_target_health = false
    }
  }
}

resource "aws_route53_record" "gate" {
  for_each = var.gate_records

  zone_id = aws_route53_zone.this.zone_id
  name    = each.value.name == "@" ? var.domain : "${each.value.name}.${var.domain}"
  type    = each.value.type
  ttl     = each.value.ttl
  records = each.value.records
}

resource "time_sleep" "gate" {
  for_each = var.gate_records

  create_duration = var.propagation_wait
  triggers        = { name = aws_route53_record.gate[each.key].name }
}

output "zone_id" {
  value = aws_route53_zone.this.zone_id
}

output "name_servers" {
  value = aws_route53_zone.this.name_servers
}

output "gate_record_names" {
  description = "Label -> record name of the gate records, available after propagation_wait."
  value       = { for k, s in time_sleep.gate : k => s.triggers.name }
}
