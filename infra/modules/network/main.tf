// Public-only VPC for the ECS Fargate service: no NAT gateway (tasks get public IPs, ADR-0014),
// so nothing here is billed by the hour. The security groups are the access control:
// CloudFront -> ALB (443) -> task (app port).

variable "name_prefix" {
  description = "Prefix for the Name tag of every resource."
  type        = string
}

variable "cidr" {
  description = "VPC CIDR block; each public subnet is a /24 carved from it."
  type        = string
  default     = "10.20.0.0/16"

  validation {
    condition     = can(cidrhost(var.cidr, 0))
    error_message = "cidr must be a valid IPv4 CIDR block."
  }
}

variable "app_port" {
  description = "Port the container listens on (Dockerfile EXPOSE)."
  type        = number
  default     = 3000

  validation {
    condition     = var.app_port >= 1 && var.app_port <= 65535
    error_message = "app_port must be between 1 and 65535."
  }
}

variable "az_count" {
  description = "Number of availability zones (one /24 public subnet each)."
  type        = number
  default     = 2

  validation {
    condition     = var.az_count >= 2 && var.az_count <= 6
    error_message = "Use between 2 and 6 availability zones (the service runs across at least two)."
  }
}

data "aws_availability_zones" "available" {
  state = "available"
  filter {
    name   = "opt-in-status"
    values = ["opt-in-not-required"]
  }
}

// AWS-managed list of the CloudFront addresses that open connections to origins.
data "aws_ec2_managed_prefix_list" "cloudfront" {
  name = "com.amazonaws.global.cloudfront.origin-facing"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, var.az_count)
}

resource "aws_vpc" "this" {
  cidr_block           = var.cidr
  enable_dns_support   = true
  enable_dns_hostnames = true

  tags = { Name = "${var.name_prefix}-vpc" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id

  tags = { Name = "${var.name_prefix}-igw" }
}

// Fargate public IPs do not come from these subnets: the ECS service's network_configuration
// must set assign_public_ip = true (default DISABLED; map_public_ip_on_launch does not apply to
// Fargate ENIs). The ecs-service step MUST set it, or ECR pulls through the IGW fail.
resource "aws_subnet" "public" {
  count = var.az_count

  vpc_id            = aws_vpc.this.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(var.cidr, 8, count.index)

  tags = { Name = "${var.name_prefix}-public-${local.azs[count.index]}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  tags = { Name = "${var.name_prefix}-public" }
}

resource "aws_route" "internet" {
  route_table_id         = aws_route_table.public.id
  destination_cidr_block = "0.0.0.0/0"
  gateway_id             = aws_internet_gateway.this.id
}

resource "aws_route_table_association" "public" {
  count = var.az_count

  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

// Take over the VPC's default security group and leave it without rules, so nothing can
// use it by accident. The default NACL is left as AWS created it (allow all).
resource "aws_default_security_group" "this" {
  vpc_id = aws_vpc.this.id

  tags = { Name = "${var.name_prefix}-default-unused" }
}

// ALB: HTTPS from CloudFront only. One 443 rule: the managed prefix list counts as one
// rule per entry (about 55 of the 60 inbound rules per group), so there is no room for port 80.
// If AWS grows the list past 60 this rule fails to apply; then raise the "rules per security
// group" quota to 120. The rule admits ANY CloudFront distribution, not only ours, so the ALB
// step must enforce the X-Origin-Verify header (fixed-403 default action,
// see docs/aws-infra-requirements.md).
resource "aws_security_group" "alb" {
  name        = "${var.name_prefix}-alb"
  description = "ALB: 443 from CloudFront only"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${var.name_prefix}-alb" }
}

resource "aws_vpc_security_group_ingress_rule" "alb_https_from_cloudfront" {
  security_group_id = aws_security_group.alb.id
  description       = "HTTPS from CloudFront origin-facing prefix list"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  prefix_list_id    = data.aws_ec2_managed_prefix_list.cloudfront.id
}

resource "aws_vpc_security_group_egress_rule" "alb_to_task" {
  security_group_id            = aws_security_group.alb.id
  description                  = "Forwarded requests and health checks to the tasks"
  ip_protocol                  = "tcp"
  from_port                    = var.app_port
  to_port                      = var.app_port
  referenced_security_group_id = aws_security_group.task.id
}

// Task: reachable from the ALB only; outbound is limited to what the app uses.
resource "aws_security_group" "task" {
  name        = "${var.name_prefix}-task"
  description = "ECS tasks: app port from the ALB only"
  vpc_id      = aws_vpc.this.id

  tags = { Name = "${var.name_prefix}-task" }
}

resource "aws_vpc_security_group_ingress_rule" "task_from_alb" {
  security_group_id            = aws_security_group.task.id
  description                  = "App port from the ALB"
  ip_protocol                  = "tcp"
  from_port                    = var.app_port
  to_port                      = var.app_port
  referenced_security_group_id = aws_security_group.alb.id
}

// Without a NAT every outbound call leaves through the internet gateway, so the egress rules
// (not the route table) are what keep the tasks to the ports they need.
resource "aws_vpc_security_group_egress_rule" "task_https" {
  security_group_id = aws_security_group.task.id
  description       = "HTTPS: ECR, Secrets Manager, CloudWatch, Bedrock, SES, Stripe, Google, Cognito, Upstash"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
  cidr_ipv4         = "0.0.0.0/0"
}

// Supabase Postgres: pooled (6543) for runtime queries, direct (5432) for migrations.
resource "aws_vpc_security_group_egress_rule" "task_postgres" {
  for_each = toset(["5432", "6543"])

  security_group_id = aws_security_group.task.id
  description       = "Supabase Postgres ${each.value}"
  ip_protocol       = "tcp"
  from_port         = tonumber(each.value)
  to_port           = tonumber(each.value)
  cidr_ipv4         = "0.0.0.0/0"
}

// The VPC resolver is the VPC base address + 2, inside the VPC CIDR.
resource "aws_vpc_security_group_egress_rule" "task_dns" {
  for_each = toset(["udp", "tcp"])

  security_group_id = aws_security_group.task.id
  description       = "DNS (${each.value}) to the VPC resolver"
  ip_protocol       = each.value
  from_port         = 53
  to_port           = 53
  cidr_ipv4         = var.cidr
}

output "vpc_id" {
  value = aws_vpc.this.id
}

output "vpc_cidr" {
  value = aws_vpc.this.cidr_block
}

output "public_subnet_ids" {
  value = aws_subnet.public[*].id
}

output "alb_sg_id" {
  value = aws_security_group.alb.id
}

output "task_sg_id" {
  value = aws_security_group.task.id
}
