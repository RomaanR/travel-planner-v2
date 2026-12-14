// Internet-facing ALB for the app. It is reachable only from CloudFront (the security group allows
// the CloudFront prefix list on 443 and nothing else) and forwards only requests that carry the
// X-Origin-Verify secret; everything else gets a fixed 403. HTTPS only: there is no port-80 listener.
//
// origin_verify_values may hold two values so the secret can be rotated with an overlap (CloudFront
// moves to the new header value while the rule still matches the old one). The values are stored in
// Terraform state by the listener rule, see modules/secrets.

variable "name" {
  type = string
}

variable "vpc_id" {
  type = string
}

variable "subnet_ids" {
  type = list(string)
}

variable "security_group_id" {
  description = "ALB security group (CloudFront only)."
  type        = string
}

variable "certificate_arn" {
  description = "ACM certificate in this region for the origin host name."
  type        = string
}

variable "additional_certificate_arns" {
  description = "Extra ACM certificates (this region) for the listener, chosen by SNI. CloudFront forwards the viewer Host, so the ALB must present a certificate for the viewer host names as well as origin_domain."
  type        = list(string)
  default     = []
}

variable "origin_verify_values" {
  description = "Accepted X-Origin-Verify values (one, or two during rotation)."
  type        = list(string)
  sensitive   = true

  validation {
    condition     = length(var.origin_verify_values) >= 1 && length(var.origin_verify_values) <= 2
    error_message = "Provide one or two origin verify values."
  }
}

variable "app_port" {
  type    = number
  default = 3000
}

variable "idle_timeout" {
  description = "Seconds. Must be at least 330 for the itinerary stream and below the app keep-alive (335 s)."
  type        = number
  default     = 330
}

variable "deletion_protection" {
  description = "Turn on at cutover."
  type        = bool
  default     = false
}

variable "zone_id" {
  description = "Route 53 zone for the origin host name."
  type        = string
}

variable "origin_domain" {
  description = "Host name CloudFront uses to reach the ALB, for example origin.travalbee.com."
  type        = string
}

resource "aws_lb" "this" {
  name                       = var.name
  load_balancer_type         = "application"
  internal                   = false
  subnets                    = var.subnet_ids
  security_groups            = [var.security_group_id]
  idle_timeout               = var.idle_timeout
  drop_invalid_header_fields = true
  desync_mitigation_mode     = "strictest"
  enable_deletion_protection = var.deletion_protection

  // No access logs yet (storage cost); add them with the observability step.
}

resource "aws_lb_target_group" "app" {
  // name_prefix (max 6 characters) so a replacement can be created before the old group is destroyed.
  name_prefix                   = "tbapp-"
  vpc_id                        = var.vpc_id
  protocol                      = "HTTP"
  port                          = var.app_port
  target_type                   = "ip"
  deregistration_delay          = 120
  load_balancing_algorithm_type = "least_outstanding_requests"

  lifecycle {
    create_before_destroy = true
  }

  stickiness {
    type    = "lb_cookie"
    enabled = false
  }

  health_check {
    path                = "/api/health"
    matcher             = "200"
    interval            = 30
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "https" {
  load_balancer_arn = aws_lb.this.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Forbidden"
      status_code  = "403"
    }
  }
}

// count (not for_each): the certificate ARNs are unknown until the certificates are issued.
resource "aws_lb_listener_certificate" "additional" {
  count = length(var.additional_certificate_arns)

  listener_arn    = aws_lb_listener.https.arn
  certificate_arn = var.additional_certificate_arns[count.index]
}

// /api/ready runs a database query and is public in the app; CloudFront forwards /api/*, so the
// ALB refuses it. The deployment gate calls it from inside the container (ECS Exec). Evaluated before
// the forwarding rule (lower number first), so a request with a valid X-Origin-Verify still gets 404.
resource "aws_lb_listener_rule" "block_ready" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 5

  action {
    type = "fixed-response"
    fixed_response {
      content_type = "text/plain"
      message_body = "Not found"
      status_code  = "404"
    }
  }

  condition {
    path_pattern {
      values = ["/api/ready"]
    }
  }
}

resource "aws_lb_listener_rule" "origin_verified" {
  listener_arn = aws_lb_listener.https.arn
  priority     = 10

  action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.app.arn
  }

  condition {
    http_header {
      http_header_name = "X-Origin-Verify"
      values           = var.origin_verify_values
    }
  }
}

// Alias A record. It coexists with the CAA record at the same name (a CNAME could not).
// No AAAA: the load balancer is IPv4 only.
resource "aws_route53_record" "origin" {
  zone_id = var.zone_id
  name    = var.origin_domain
  type    = "A"

  alias {
    name                   = aws_lb.this.dns_name
    zone_id                = aws_lb.this.zone_id
    evaluate_target_health = true
  }
}

output "alb_arn" {
  value = aws_lb.this.arn
}

output "alb_dns_name" {
  value = aws_lb.this.dns_name
}

output "target_group_arn" {
  value = aws_lb_target_group.app.arn
  // ECS may attach the target group only once a listener rule routes to it.
  depends_on = [aws_lb_listener_rule.origin_verified]
}

output "listener_arn" {
  value = aws_lb_listener.https.arn
}

// CloudWatch dimension values (AWS/ApplicationELB): the part of the ARN after "loadbalancer/" and after the
// last ":" respectively.
output "alb_arn_suffix" {
  value = aws_lb.this.arn_suffix
}

output "target_group_arn_suffix" {
  value = aws_lb_target_group.app.arn_suffix
}
