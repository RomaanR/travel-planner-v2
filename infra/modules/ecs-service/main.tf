// ECS Fargate (ARM64) cluster, task definition, service and autoscaling for the app container.
// Tasks run in public subnets with public IPs (no NAT) behind the ALB target group.
// CI (github-oidc role) registers new task definition revisions and updates the service, so
// Terraform ignores task_definition and desired_count after creation (autoscaling owns the count).
// The service starts with desired_count 0: no image exists yet.

variable "name" {
  description = "Cluster name; also the prefix of the service, task family, log group and roles."
  type        = string
}

variable "repository_url" {
  type = string
}

variable "repository_arn" {
  type = string
}

variable "image_tag" {
  description = "Initial image tag. CI deploys by registering new task definition revisions."
  type        = string
  default     = "bootstrap"
}

variable "subnet_ids" {
  type = list(string)
}

variable "security_group_id" {
  description = "Task security group."
  type        = string
}

variable "target_group_arn" {
  type = string
}

variable "container_port" {
  type    = number
  default = 3000
}

variable "cpu" {
  type    = number
  default = 1024
}

variable "memory" {
  type    = number
  default = 2048
}

variable "desired_count" {
  description = "Initial task count; ignored afterwards (autoscaling owns it)."
  type        = number
  default     = 0
}

variable "cutover" {
  description = "false: autoscaling minimum 0 (service not forced up, no image yet). true: minimum is min_capacity."
  type        = bool
  default     = false
}

variable "min_capacity" {
  description = "Autoscaling minimum once cutover is true. 2 puts tasks in two AZs; 1 means an outage while a failed task is replaced."
  type        = number
  default     = 2
}

variable "max_capacity" {
  type    = number
  default = 3
}

variable "cpu_target" {
  description = "Target average CPU utilisation (percent) for scaling."
  type        = number
  default     = 60
}

variable "health_check_grace_period" {
  description = "Seconds ECS ignores failing ALB health checks after a task starts (Next startup)."
  type        = number
  default     = 60
}

variable "log_retention_days" {
  type    = number
  default = 30
}

variable "environment" {
  description = "Non-secret environment variables for the container."
  type        = map(string)
}

variable "secrets" {
  description = "Environment variable name -> SSM parameter ARN."
  type        = map(string)
}

variable "secrets_read_policy_json" {
  description = "Policy letting the execution role read the secret parameters."
  type        = string
}

variable "ses_identity_arn" {
  description = "SES identity the task may send from."
  type        = string
}

variable "cognito_user_pool_arn" {
  description = "Cognito user pool the task may administer (delete users, sign them out everywhere). null: no Cognito permissions."
  type        = string
  default     = null
}

variable "bedrock_model_id" {
  description = "Inference profile id the app calls."
  type        = string
  default     = "us.anthropic.claude-sonnet-4-6"
}

variable "llm_provider" {
  description = "Which API the app calls Claude through: \"bedrock\" (default) or \"anthropic\" (direct API, needs the ANTHROPIC_API_KEY secret)."
  type        = string
  default     = "bedrock"

  validation {
    condition     = contains(["bedrock", "anthropic"], var.llm_provider)
    error_message = "llm_provider must be \"bedrock\" or \"anthropic\"."
  }
}

variable "bedrock_model_regions" {
  description = "Regions the inference profile routes to (aws bedrock get-inference-profile)."
  type        = list(string)
  default     = ["us-east-1", "us-east-2", "us-west-2"]
}

data "aws_caller_identity" "current" {}
data "aws_region" "current" {}

locals {
  account_id  = data.aws_caller_identity.current.account_id
  region      = data.aws_region.current.region
  service     = "${var.name}-app"
  profile_arn = "arn:aws:bedrock:${local.region}:${local.account_id}:inference-profile/${var.bedrock_model_id}"
  // us.anthropic.claude-sonnet-4-6 -> anthropic.claude-sonnet-4-6
  foundation_model = regex("^[a-z]+\\.(.+)$", var.bedrock_model_id)[0]
}

resource "aws_ecs_cluster" "this" {
  name = var.name

  // Container Insights is billed per custom metric and the doc does not ask for it:
  // logs and ALB metrics cover the alarms. Enable later if per-task metrics are needed.
  setting {
    name  = "containerInsights"
    value = "disabled"
  }
}

resource "aws_cloudwatch_log_group" "app" {
  name              = "/ecs/${local.service}"
  retention_in_days = var.log_retention_days
}

data "aws_iam_policy_document" "ecs_tasks_trust" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ecs-tasks.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

// Execution role: used by ECS itself to pull the image, write logs and fetch secrets.
resource "aws_iam_role" "execution" {
  name               = "${var.name}-task-execution"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "execution" {
  statement {
    sid       = "EcrLogin"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "EcrPull"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [var.repository_arn]
  }

  statement {
    sid       = "Logs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.app.arn}:*"]
  }
}

resource "aws_iam_role_policy" "execution" {
  name   = "${var.name}-task-execution"
  role   = aws_iam_role.execution.id
  policy = data.aws_iam_policy_document.execution.json
}

// SecureString parameters use the default aws/ssm key, which needs no kms:Decrypt grant.
resource "aws_iam_role_policy" "execution_secrets" {
  name   = "${var.name}-task-execution-secrets"
  role   = aws_iam_role.execution.id
  policy = var.secrets_read_policy_json
}

// Task role: what the app itself may call.
resource "aws_iam_role" "task" {
  name               = "${var.name}-task"
  assume_role_policy = data.aws_iam_policy_document.ecs_tasks_trust.json
}

data "aws_iam_policy_document" "task" {
  statement {
    sid       = "BedrockInferenceProfile"
    actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [local.profile_arn]
  }

  // The profile routes to the foundation model in each of these regions; calls made through the
  // profile only, so the profile ARN is required as a condition.
  statement {
    sid       = "BedrockFoundationModelViaProfile"
    actions   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
    resources = [for r in var.bedrock_model_regions : "arn:aws:bedrock:${r}::foundation-model/${local.foundation_model}"]
    condition {
      test     = "ArnEquals"
      variable = "bedrock:InferenceProfileArn"
      values   = [local.profile_arn]
    }
  }

  // Bedrock checks the account's Marketplace subscription for the model; no resource-level support.
  statement {
    sid       = "MarketplaceSubscriptionCheck"
    actions   = ["aws-marketplace:ViewSubscriptions"]
    resources = ["*"]
  }

  statement {
    sid       = "SendSupportEmail"
    actions   = ["ses:SendEmail"]
    resources = [var.ses_identity_arn]
  }

  // Account deletion, "sign out everywhere" and the admin Users table emails (ListUsers finds Google users by sub).
  // SignUp, InitiateAuth, ConfirmSignUp, ForgotPassword and RevokeToken are unauthenticated calls (they carry
  // SECRET_HASH) and need no IAM.
  dynamic "statement" {
    for_each = var.cognito_user_pool_arn == null ? [] : [var.cognito_user_pool_arn]
    content {
      sid       = "CognitoAdminOwnPool"
      actions   = ["cognito-idp:AdminDeleteUser", "cognito-idp:AdminUserGlobalSignOut", "cognito-idp:AdminGetUser", "cognito-idp:ListUsers"]
      resources = [statement.value]
    }
  }

  // ECS Exec (deployment gate, debugging). These actions do not support resource scoping.
  statement {
    sid = "EcsExec"
    actions = [
      "ssmmessages:CreateControlChannel",
      "ssmmessages:CreateDataChannel",
      "ssmmessages:OpenControlChannel",
      "ssmmessages:OpenDataChannel",
    ]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "task" {
  name   = "${var.name}-task"
  role   = aws_iam_role.task.id
  policy = data.aws_iam_policy_document.task.json
}

// skip_destroy keeps old revisions when Terraform replaces this one (CI may still be rolling them out).
// Changes made here (environment, secrets, roles, cpu) reach the service only through a CI deploy that
// clones the family's latest revision, or a manual update-service: the service ignores task_definition.
resource "aws_ecs_task_definition" "app" {
  skip_destroy             = true
  family                   = local.service
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.cpu
  memory                   = var.memory
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = "ARM64"
  }

  container_definitions = jsonencode([
    {
      name      = "app"
      image     = "${var.repository_url}:${var.image_tag}"
      essential = true

      portMappings = [{ containerPort = var.container_port, protocol = "tcp" }]

      // The USER comes from the image (node). The root filesystem stays writable: Next writes its
      // image-optimizer cache to .next/cache and needs /tmp, and the ECS Exec agent writes to the
      // container too; a read-only root would need extra volumes.
      readonlyRootFilesystem = false

      // 120 s is the Fargate maximum; the app drains in-flight generations inside it.
      stopTimeout = 120

      // ECS ignores the Dockerfile HEALTHCHECK; the image has no curl. tini is already PID 1
      // (ENTRYPOINT), so initProcessEnabled is not set.
      healthCheck = {
        command = [
          "CMD", "node", "-e",
          "fetch('http://127.0.0.1:${var.container_port}/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))",
        ]
        interval    = 30
        timeout     = 5
        retries     = 3
        startPeriod = 20
      }

      // BEDROCK_MODEL_ID comes from the same variable as the IAM policy so the two cannot drift
      // (it equals the default in src/lib/llm.ts).
      // HOSTNAME must be set here: the Dockerfile ENV is overridden by the container hostname at run time,
      // so Next.js would bind only to the task IP and the 127.0.0.1 container health check would be refused
      // (ECS then replaces the task every ~2 minutes while the ALB still reports it healthy).
      environment = [for k, v in merge(var.environment, {
        AWS_REGION       = local.region
        BEDROCK_MODEL_ID = var.bedrock_model_id
        HOSTNAME         = "0.0.0.0"
        LLM_PROVIDER     = var.llm_provider
      }) : { name = k, value = v }]
      secrets = [for k, arn in var.secrets : { name = k, valueFrom = arn }]

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.app.name
          "awslogs-region"        = local.region
          "awslogs-stream-prefix" = "app"
        }
      }
    },
  ])
}

resource "aws_ecs_service" "app" {
  name                   = local.service
  cluster                = aws_ecs_cluster.this.id
  task_definition        = aws_ecs_task_definition.app.arn
  launch_type            = "FARGATE"
  desired_count          = var.desired_count
  enable_execute_command = true

  deployment_minimum_healthy_percent = 100
  deployment_maximum_percent         = 200
  health_check_grace_period_seconds  = var.health_check_grace_period

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = var.subnet_ids
    security_groups  = [var.security_group_id]
    assign_public_ip = true // required: no NAT, so this is how tasks reach ECR and the internet
  }

  load_balancer {
    target_group_arn = var.target_group_arn
    container_name   = "app"
    container_port   = var.container_port
  }

  lifecycle {
    ignore_changes = [task_definition, desired_count]
  }
}

resource "aws_appautoscaling_target" "app" {
  service_namespace  = "ecs"
  scalable_dimension = "ecs:service:DesiredCount"
  resource_id        = "service/${aws_ecs_cluster.this.name}/${aws_ecs_service.app.name}"
  // Target tracking scales an idle service (0 tasks, no CPU data) to the minimum, so a service that
  // is serving traffic needs BOTH cutover = true and a nonzero desired count; otherwise it ends at 0.
  min_capacity = var.cutover ? var.min_capacity : 0
  max_capacity = var.max_capacity
}

resource "aws_appautoscaling_policy" "cpu" {
  name               = "${local.service}-cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.app.service_namespace
  scalable_dimension = aws_appautoscaling_target.app.scalable_dimension
  resource_id        = aws_appautoscaling_target.app.resource_id

  target_tracking_scaling_policy_configuration {
    target_value = var.cpu_target
    // Scale in slowly: a task being removed may hold itinerary streams of up to about 290 s.
    // Scale out quickly.
    scale_in_cooldown  = 300
    scale_out_cooldown = 60
    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}

output "cluster_name" {
  value = aws_ecs_cluster.this.name
}

output "service_name" {
  value = aws_ecs_service.app.name
}

output "task_role_arn" {
  value = aws_iam_role.task.arn
}

output "execution_role_arn" {
  value = aws_iam_role.execution.arn
}

output "log_group_name" {
  value = aws_cloudwatch_log_group.app.name
}
