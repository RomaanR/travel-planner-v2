// CloudFront distribution in front of the ALB, plus the Route 53 alias records for the host names it serves.
// Behaviours, cache keys and timeouts follow docs/aws-infra-requirements.md ("CloudFront behaviours and
// caching"); read it before changing anything here. Highlights:
//
//  - Every behaviour uses the managed origin request policy AllViewerAndCloudFrontHeaders-2022-06, so the
//    app always receives CloudFront-Viewer-Address (its client IP for rate limits; CloudFront overwrites any
//    value a client sends), Host, Authorization, cookies and the query string. What reaches the origin is
//    separate from the cache key, which each cache policy below defines.
//  - Origin: the ALB host name, HTTPS only, with the secret X-Origin-Verify header the ALB rule checks.
//    Host is forwarded, so the ALB must present a certificate for the viewer host names too (the root attaches
//    one next to the origin.<domain> certificate).
//  - Origin response timeout 60 s and keep-alive 60 s, set explicitly. The response timeout is the longest
//    silence between two reads from the origin, not a total: the itinerary stream (up to about 290 s) writes
//    a heartbeat every 15 s. No response completion timeout is set, because that one is a total and would
//    cut the stream.
//  - No compression and no caching on /api/*, so the NDJSON stream is passed through unbuffered.
//  - A viewer-request function (www-redirect.js) on every behaviour answers 301 for Host www.<domain>. A new
//    behaviour must carry it too.
//  - No response headers policy: the app sends HSTS itself (a second header would be a duplicate) and the
//    project deliberately has no Content-Security-Policy at the edge.
//
// Provider: any region works (CloudFront and Route 53 are global). The web ACL must be the scope CLOUDFRONT
// one from the waf module and the certificate must be from us-east-1.

variable "name" {
  description = "Prefix for policies and the distribution comment."
  type        = string
}

variable "origin_domain" {
  description = "Host name CloudFront uses to reach the ALB, for example origin.travalbee.com."
  type        = string
}

variable "origin_verify_value" {
  description = "Secret sent as X-Origin-Verify. Lands in state (documented exception, see modules/secrets)."
  type        = string
  sensitive   = true
}

variable "certificate_arn" {
  description = "ACM certificate in us-east-1 that covers every alias."
  type        = string
}

variable "aliases" {
  description = "Host names the distribution answers to (must all be on the certificate)."
  type        = list(string)
}

variable "alias_record_names" {
  description = "Subset of aliases that get an A and AAAA alias record in the zone. Names not listed here keep their current DNS record."
  type        = list(string)
  default     = []
}

variable "zone_id" {
  description = "Route 53 zone that holds the alias records."
  type        = string
}

variable "web_acl_arn" {
  description = "WAFv2 web ACL (scope CLOUDFRONT)."
  type        = string
}

variable "price_class" {
  description = "PriceClass_100 serves North America and Europe from the cheapest edges; viewers elsewhere are still served, from a farther edge. PriceClass_200 adds Asia, the Middle East and Africa, PriceClass_All everywhere."
  type        = string
  default     = "PriceClass_100"

  validation {
    condition     = contains(["PriceClass_100", "PriceClass_200", "PriceClass_All"], var.price_class)
    error_message = "price_class must be PriceClass_100, PriceClass_200 or PriceClass_All."
  }
}

variable "origin_read_timeout" {
  description = "Seconds of silence from the origin before CloudFront gives up. The account quota allows 1 to 120; the spec asks for 60."
  type        = number
  default     = 60

  validation {
    condition     = var.origin_read_timeout >= 1 && var.origin_read_timeout <= 120
    error_message = "origin_read_timeout must be between 1 and 120 seconds."
  }
}

variable "origin_keepalive_timeout" {
  description = "Seconds CloudFront keeps an idle origin connection open. The spec asks for 60 or less."
  type        = number
  default     = 60

  validation {
    condition     = var.origin_keepalive_timeout >= 1 && var.origin_keepalive_timeout <= 60
    error_message = "origin_keepalive_timeout must be between 1 and 60 seconds."
  }
}

variable "cache_news" {
  description = "Cache /news and /news/* HTML (cache key: the four RSC headers plus the topic and country query strings). Set false to disable caching there if the pages ever send Set-Cookie or per-user content."
  type        = bool
  default     = true
}

variable "public_file_paths" {
  description = "Path patterns of unhashed files under public/ (and the app icons), cached for a day."
  type        = list(string)
  default = [
    "/country-photos/*",
    "/flags/*",
    "/sample/*",
    "/icon-*.png",
    "/apple-icon.png",
    "/icon.png",
    "/favicon*",
    "/bee*.png",
    "/how-it-works-poster.jpg",
  ]
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

// TTL 1 s to 1 year, default 1 day, gzip and brotli, nothing in the key: honours the origin Cache-Control.
data "aws_cloudfront_cache_policy" "optimized" {
  name = "Managed-CachingOptimized"
}

data "aws_cloudfront_origin_request_policy" "viewer" {
  name = "Managed-AllViewerAndCloudFrontHeaders-2022-06"
}

locals {
  origin_id = "alb"

  // Defaults for a cache policy that keys on the URL only; each entry below overrides what differs.
  url_only = { headers = [], query_strings = [], all_query_strings = false, encoding = true }

  cache_policies = {
    // Unhashed files under public/: a changed file takes up to a day to reach visitors.
    public-files = merge(local.url_only, { min = 86400, default = 86400, max = 31536000 })

    // The 9.9 MB video. Range reaches the origin through the origin request policy but is not in the key;
    // CloudFront answers byte ranges from the cached full object. No compression.
    video = merge(local.url_only, { min = 86400, default = 86400, max = 31536000, encoding = false })

    // next/image: the optimiser varies on Accept (AVIF/WebP) and only reads url, w and q.
    next-image = merge(local.url_only, { min = 0, default = 86400, max = 31536000, encoding = false, headers = ["Accept"], query_strings = ["url", "w", "q"] })

    // Capped at 5 minutes whatever the origin says (the app sends max-age=0, must-revalidate).
    service-worker = merge(local.url_only, { min = 0, default = 0, max = 300 })

    // News HTML (origin: s-maxage=3600, stale-while-revalidate, stale-if-error). The four Next.js RSC request
    // headers keep a client-side navigation's payload apart from the HTML document. Only topic and country
    // are in the key; any other query parameter is ignored, so ?x=1, ?x=2, ... cannot create new entries.
    news = merge(local.url_only, { min = 0, default = 0, max = 86400, headers = ["RSC", "Next-Router-Prefetch", "Next-Router-State-Tree", "Next-Url"], query_strings = ["topic", "country"] })

    // The app cannot ask for caching here (Next hard-codes max-age=0), so the minimum TTL does.
    sitemap = merge(local.url_only, { min = 3600, default = 3600, max = 86400 })

    // /api/photo and /api/staticmap: the whole query string selects the image. The origin sends long public
    // caching; without a header the default of 0 keeps errors from being stored.
    query-proxy = merge(local.url_only, { min = 0, default = 0, max = 31536000, encoding = false, all_query_strings = true })
  }

  read_methods = ["GET", "HEAD"]
  all_methods  = ["GET", "HEAD", "OPTIONS", "PUT", "POST", "PATCH", "DELETE"]

  news_policy_id = var.cache_news ? aws_cloudfront_cache_policy.this["news"].id : data.aws_cloudfront_cache_policy.disabled.id

  // Order matters: CloudFront uses the first pattern that matches, so the specific ones come first and
  // /api/* (which also catches the itinerary stream and the cron routes) last.
  behaviours = concat(
    [
      { path = "/_next/static/*", policy = data.aws_cloudfront_cache_policy.optimized.id, methods = local.read_methods, compress = true },
      { path = "/_next/image*", policy = aws_cloudfront_cache_policy.this["next-image"].id, methods = local.read_methods, compress = false },
      { path = "/how-it-works.mp4", policy = aws_cloudfront_cache_policy.this["video"].id, methods = local.read_methods, compress = false },
      { path = "/sw.js", policy = aws_cloudfront_cache_policy.this["service-worker"].id, methods = local.read_methods, compress = true },
      { path = "/news", policy = local.news_policy_id, methods = local.read_methods, compress = var.cache_news },
      { path = "/news/*", policy = local.news_policy_id, methods = local.read_methods, compress = var.cache_news },
      { path = "/sitemap.xml", policy = aws_cloudfront_cache_policy.this["sitemap"].id, methods = local.read_methods, compress = true },
      { path = "/api/photo", policy = aws_cloudfront_cache_policy.this["query-proxy"].id, methods = local.read_methods, compress = false },
      { path = "/api/staticmap", policy = aws_cloudfront_cache_policy.this["query-proxy"].id, methods = local.read_methods, compress = false },
    ],
    [for p in var.public_file_paths : { path = p, policy = aws_cloudfront_cache_policy.this["public-files"].id, methods = local.read_methods, compress = true }],
    [
      // Everything else under /api: never cached, every method, unbuffered. Includes /api/itinerary-stream.
      { path = "/api/*", policy = data.aws_cloudfront_cache_policy.disabled.id, methods = local.all_methods, compress = false },
    ],
  )
}

resource "aws_cloudfront_cache_policy" "this" {
  for_each = local.cache_policies

  name        = "${var.name}-${each.key}"
  min_ttl     = each.value.min
  default_ttl = each.value.default
  max_ttl     = each.value.max

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = each.value.encoding
    enable_accept_encoding_brotli = each.value.encoding

    cookies_config {
      cookie_behavior = "none"
    }

    headers_config {
      header_behavior = length(each.value.headers) > 0 ? "whitelist" : "none"
      dynamic "headers" {
        for_each = length(each.value.headers) > 0 ? [each.value.headers] : []
        content {
          items = headers.value
        }
      }
    }

    query_strings_config {
      query_string_behavior = each.value.all_query_strings ? "all" : (length(each.value.query_strings) > 0 ? "whitelist" : "none")
      dynamic "query_strings" {
        for_each = length(each.value.query_strings) > 0 ? [each.value.query_strings] : []
        content {
          items = query_strings.value
        }
      }
    }
  }
}

resource "aws_cloudfront_function" "www_redirect" {
  name    = "${var.name}-www-redirect"
  comment = "301 from www.<domain> to <domain>"
  runtime = "cloudfront-js-2.0"
  publish = true
  code    = file("${path.module}/www-redirect.js")
}

resource "aws_cloudfront_distribution" "this" {
  enabled         = true
  is_ipv6_enabled = true
  http_version    = "http2and3"
  price_class     = var.price_class
  aliases         = var.aliases
  web_acl_id      = var.web_acl_arn
  comment         = "${var.name} app"

  origin {
    origin_id   = local.origin_id
    domain_name = var.origin_domain

    custom_origin_config {
      http_port                = 80 // required by the API; unused with https-only
      https_port               = 443
      origin_protocol_policy   = "https-only"
      origin_ssl_protocols     = ["TLSv1.2"]
      origin_read_timeout      = var.origin_read_timeout
      origin_keepalive_timeout = var.origin_keepalive_timeout
    }

    custom_header {
      name  = "X-Origin-Verify"
      value = var.origin_verify_value
    }
  }

  dynamic "ordered_cache_behavior" {
    for_each = local.behaviours
    content {
      path_pattern             = ordered_cache_behavior.value.path
      target_origin_id         = local.origin_id
      viewer_protocol_policy   = "redirect-to-https"
      allowed_methods          = ordered_cache_behavior.value.methods
      cached_methods           = local.read_methods
      compress                 = ordered_cache_behavior.value.compress
      cache_policy_id          = ordered_cache_behavior.value.policy
      origin_request_policy_id = data.aws_cloudfront_origin_request_policy.viewer.id

      function_association {
        event_type   = "viewer-request"
        function_arn = aws_cloudfront_function.www_redirect.arn
      }
    }
  }

  // Dynamic pages are per-user (signed-in state) and server actions POST to them: no caching, every method.
  default_cache_behavior {
    target_origin_id         = local.origin_id
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = local.all_methods
    cached_methods           = local.read_methods
    compress                 = false
    cache_policy_id          = data.aws_cloudfront_cache_policy.disabled.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.viewer.id

    function_association {
      event_type   = "viewer-request"
      function_arn = aws_cloudfront_function.www_redirect.arn
    }
  }

  // No custom error responses: CloudFront's default (cache origin 5xx for 10 s) is acceptable, and
  // origin failures on /news are marked no-store by the app.

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    acm_certificate_arn      = var.certificate_arn
    ssl_support_method       = "sni-only"
    minimum_protocol_version = "TLSv1.2_2021"
  }

  // No access logs yet (storage cost); add them with the observability step.
}

resource "aws_route53_record" "alias" {
  for_each = { for pair in setproduct(var.alias_record_names, ["A", "AAAA"]) : "${pair[0]}-${pair[1]}" => pair }

  zone_id = var.zone_id
  name    = each.value[0]
  type    = each.value[1]

  alias {
    name                   = aws_cloudfront_distribution.this.domain_name
    zone_id                = aws_cloudfront_distribution.this.hosted_zone_id
    evaluate_target_health = false
  }
}

output "distribution_id" {
  value = aws_cloudfront_distribution.this.id
}

output "distribution_arn" {
  value = aws_cloudfront_distribution.this.arn
}

output "domain_name" {
  value = aws_cloudfront_distribution.this.domain_name
}

output "hosted_zone_id" {
  description = "Zone id to use as the target of Route 53 alias records."
  value       = aws_cloudfront_distribution.this.hosted_zone_id
}
