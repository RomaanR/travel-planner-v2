terraform {
  required_version = ">= 1.10"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    time = {
      source  = "hashicorp/time"
      version = "~> 0.13"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6"
    }
  }

  // Bucket created by infra/bootstrap. Locking uses the S3 native lockfile.
  backend "s3" {
    bucket       = "travalbee-tfstate-058101181004"
    key          = "prod/terraform.tfstate"
    region       = "us-east-2"
    encrypt      = true
    use_lockfile = true
  }
}

locals {
  project = "travalbee"
  tags = {
    Project   = "travalbee"
    Env       = "prod"
    Owner     = "opsisx"
    ManagedBy = "terraform"
  }
}

// Workloads: us-east-2 (the organization policy leaves only this region fully open).
provider "aws" {
  region = "us-east-2"
  default_tags {
    tags = local.tags
  }
}

// Global-service certificates (CloudFront, WAF) must live in us-east-1.
provider "aws" {
  alias  = "us_east_1"
  region = "us-east-1"
  default_tags {
    tags = local.tags
  }
}
