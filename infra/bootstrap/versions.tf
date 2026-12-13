terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
  // Local state on purpose: this root creates the state bucket (chicken-and-egg).
  // It holds no secrets. infra/envs/prod stores its state in the bucket created here.
}

provider "aws" {
  region = var.region
  default_tags {
    tags = local.tags
  }
}
