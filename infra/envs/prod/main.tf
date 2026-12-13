// Production stack, composed from modules. S2 adds the network, ECS, ALB, CloudFront and the
// rest; this first slice is DNS plus the certificates and SES identity requested in S0.

variable "domain" {
  type    = string
  default = "travalbee.com"
}

locals {
  // Escape helper: Route 53 requires TXT values to be wrapped in quotes.
  q = "\""

  // Mirror of the records served by Vercel DNS on 2026-12-13, so delegating the domain
  // changes nothing. Vercel ALIAS records become A (apex) and CNAME (www, wildcard).
  // Apex 76.76.21.21 is Vercel's anycast address; verified to serve the same deployment.
  // Cutover (S4) UPSERTs the apex and www records to CloudFront.
  records = {
    apex_a = { name = "@", type = "A", ttl = 60, records = ["76.76.21.21"] }
    www    = { name = "www", type = "CNAME", ttl = 60, records = ["cname.vercel-dns-017.com"] }
    wild   = { name = "*", type = "CNAME", ttl = 60, records = ["cname.vercel-dns-017.com"] }

    google_verify = { name = "@", type = "TXT", ttl = 300, records = ["google-site-verification=TEyp0as9jWroCkGRKsdW6g0nDAKt7uX-Fe5lvTub3sg"] }
    caa = {
      name = "@", type = "CAA", ttl = 3600,
      records = [
        "0 issue ${local.q}amazon.com${local.q}",
        "0 issue ${local.q}amazontrust.com${local.q}",
        "0 issue ${local.q}awstrust.com${local.q}",
        "0 issue ${local.q}amazonaws.com${local.q}",
        "0 issue ${local.q}pki.goog${local.q}",
        "0 issue ${local.q}sectigo.com${local.q}",
        "0 issue ${local.q}letsencrypt.org${local.q}",
      ]
    }

    // Clerk (removed when Cognito replaces it)
    clerk_dkim1 = { name = "clk._domainkey", type = "CNAME", ttl = 3600, records = ["dkim1.39c33kbol60d.clerk.services"] }
    clerk_dkim2 = { name = "clk2._domainkey", type = "CNAME", ttl = 3600, records = ["dkim2.39c33kbol60d.clerk.services"] }
    clerk_mail  = { name = "clkmail", type = "CNAME", ttl = 3600, records = ["mail.39c33kbol60d.clerk.services"] }
    clerk_acct  = { name = "accounts", type = "CNAME", ttl = 3600, records = ["accounts.clerk.services"] }
    clerk_front = { name = "clerk", type = "CNAME", ttl = 3600, records = ["frontend-api.clerk.services"] }

    // Resend email (removed when SES replaces it)
    resend_spf  = { name = "send", type = "TXT", ttl = 3600, records = ["v=spf1 include:amazonses.com ~all"] }
    resend_mx   = { name = "send", type = "MX", ttl = 3600, records = ["10 feedback-smtp.us-east-1.amazonses.com"] }
    resend_dkim = { name = "resend._domainkey", type = "TXT", ttl = 3600, records = ["p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCj/SmP4zy69tFI0VoTqjb3spfRNwsEny7tYnwLxmbNZVaxkU193gsakGytqkvf9tadmPy3mkkxIlWtXO9bXq+laUhHjJ39lZYTd6cz8eRYFGryGsUcGRItAl0x01uX3UDIASufAwyx/UyJxpfJ92An/Sb0q2vHQXuHkWRxBF6YdwIDAQAB"] }
  }
}

module "dns" {
  source  = "../../modules/dns"
  domain  = var.domain
  comment = "TravalBee public zone (Terraform)"
  records = local.records
}

// CloudFront certificate (us-east-1). Requested in S0 with the CLI, then imported.
module "cert_cloudfront" {
  source                    = "../../modules/acm-certificate"
  providers                 = { aws = aws.us_east_1 }
  domain_name               = var.domain
  subject_alternative_names = ["www.${var.domain}", "preview.${var.domain}", "staging.${var.domain}"]
  zone_id                   = module.dns.zone_id
}

// ALB origin certificate (us-east-2): CloudFront reaches the ALB on this name.
module "cert_origin" {
  source      = "../../modules/acm-certificate"
  domain_name = "origin.${var.domain}"
  zone_id     = module.dns.zone_id
}

module "ses" {
  source  = "../../modules/ses-domain"
  domain  = var.domain
  zone_id = module.dns.zone_id
}

// Adopt the resources created by hand in S0.
import {
  to = module.cert_cloudfront.aws_acm_certificate.this
  id = "arn:aws:acm:us-east-1:058101181004:certificate/336d0dce-9db5-4f8f-90a3-77db6cd1ff26"
}

import {
  to = module.cert_origin.aws_acm_certificate.this
  id = "arn:aws:acm:us-east-2:058101181004:certificate/9c7fcb52-f155-4097-92a2-5e8ac44471e8"
}

import {
  to = module.ses.aws_sesv2_email_identity.this
  id = "travalbee.com"
}

output "name_servers" {
  description = "Set these four name servers at the registrar (Name.com) to delegate the domain."
  value       = module.dns.name_servers
}

output "zone_id" {
  value = module.dns.zone_id
}
