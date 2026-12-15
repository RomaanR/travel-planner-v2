<#
.SYNOPSIS
  Puts the Google OAuth client into the Cognito "Google" identity provider, reading the values from SSM
  (/travalbee/prod/GOOGLE_OAUTH_CLIENT_ID and GOOGLE_OAUTH_CLIENT_SECRET) WITHOUT ever printing them.

.DESCRIPTION
  Terraform creates the identity provider with placeholder credentials and ignores later changes to them, so the
  Google secret never enters Terraform state. This script writes the real values with
  `aws cognito-idp update-identity-provider`.
  - Default is a DRY RUN: it shows the pool ids, whether both SSM values are set, and what it would do.
    Nothing is written. -Apply performs the update.
  - The secret is decrypted inside the script, written to a temp file (no BOM) that is passed to the AWS CLI as
    file://, and the file is deleted straight away. It is never put on a command line or the console.
  - Pool ids come from the parameters, or else from `terraform output` in infra/envs/prod.
  - -Dev also updates the dev pool (localhost). The dev pool's prefix domain needs its own redirect URI in the
    Google OAuth client; the script prints it.

  Run it yourself in a normal PowerShell window (it needs your AWS login: `aws login`).

.EXAMPLE
  .\scripts\set-google-idp.ps1                 # dry run, prod pool
  .\scripts\set-google-idp.ps1 -Apply          # update the prod pool
  .\scripts\set-google-idp.ps1 -Apply -Dev     # update the prod and the dev pool
#>
[CmdletBinding()]
param(
  [string]$Region          = "us-east-2",
  [string]$Prefix          = "/travalbee/prod",
  [string]$UserPoolId,
  [string]$DevUserPoolId,
  [string]$TerraformDir,
  [switch]$Dev,
  [switch]$Apply
)

$ErrorActionPreference = "Stop"
if (-not $TerraformDir) { $TerraformDir = Join-Path (Split-Path -Parent $MyInvocation.MyCommand.Path) "..\infra\envs\prod" }

function Get-TerraformOutput([string]$name) {
  $ErrorActionPreference = "Continue"   # Windows PowerShell 5.1 turns native stderr into a terminating error
  $out = & terraform "-chdir=$TerraformDir" output -raw $name 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
  return ($out | Out-String).Trim()
}

function Get-SsmValue([string]$name) {
  $ErrorActionPreference = "Continue"
  $v = & aws ssm get-parameter --region $Region --name "$Prefix/$name" --with-decryption --query "Parameter.Value" --output text 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $v) { return $null }
  return ($v | Out-String).Trim()
}

if (-not $UserPoolId) { $UserPoolId = Get-TerraformOutput "cognito_user_pool_id" }
if (-not $UserPoolId) { throw "Prod pool id unknown: pass -UserPoolId or run terraform init in $TerraformDir." }
$pools = @([pscustomobject]@{ Label = "prod"; Id = $UserPoolId })
if ($Dev) {
  if (-not $DevUserPoolId) { $DevUserPoolId = Get-TerraformOutput "cognito_dev_user_pool_id" }
  if (-not $DevUserPoolId) { throw "Dev pool id unknown: pass -DevUserPoolId." }
  $pools += [pscustomobject]@{ Label = "dev"; Id = $DevUserPoolId }
}

$clientId = Get-SsmValue "GOOGLE_OAUTH_CLIENT_ID"
$clientSecret = Get-SsmValue "GOOGLE_OAUTH_CLIENT_SECRET"
$haveId = [bool]$clientId -and $clientId -notmatch "^PLACEHOLDER"
$haveSecret = [bool]$clientSecret -and $clientSecret -notmatch "^PLACEHOLDER"

Write-Host ""
Write-Host ("Mode: " + $(if ($Apply) { "APPLY (updates Cognito)" } else { "DRY RUN (nothing is changed)" }))
Write-Host "Region: $Region   SSM prefix: $Prefix"
Write-Host ("GOOGLE_OAUTH_CLIENT_ID:     " + $(if ($haveId) { "set" } else { "MISSING or placeholder" }))
Write-Host ("GOOGLE_OAUTH_CLIENT_SECRET: " + $(if ($haveSecret) { "set" } else { "MISSING or placeholder" }))
foreach ($p in $pools) { Write-Host ("Pool {0,-5} {1}" -f $p.Label, $p.Id) }
Write-Host ""
Write-Host "Authorized redirect URIs the Google OAuth client must list:"
Write-Host "  https://auth.travalbee.com/oauth2/idpresponse"
if ($Dev) {
  $devDomain = Get-TerraformOutput "cognito_dev_domain"
  if ($devDomain) { Write-Host "  https://$devDomain/oauth2/idpresponse" }
}
Write-Host ""

if (-not ($haveId -and $haveSecret)) {
  Write-Host "Set both values first: scripts/set-aws-secrets.ps1 -Apply (from .env.local) or aws ssm put-parameter --overwrite." -ForegroundColor Yellow
  if ($Apply) { throw "Google OAuth values are not set in SSM." }
  return
}

if (-not $Apply) {
  Write-Host ("Dry run complete. Would update the Google identity provider in {0} pool(s)." -f $pools.Count)
  Write-Host "Re-run with -Apply to do it."
  return
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
$tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ("idp-" + [guid]::NewGuid().ToString("N")))
try {
  $json = [ordered]@{ client_id = $clientId; client_secret = $clientSecret; authorize_scopes = "openid email profile" } | ConvertTo-Json -Compress
  [System.IO.File]::WriteAllText($tmp, $json, $utf8)
  $uri = "file://" + ($tmp -replace "\\", "/")
  $ErrorActionPreference = "Continue"
  foreach ($p in $pools) {
    & aws cognito-idp update-identity-provider --region $Region --user-pool-id $p.Id --provider-name Google --provider-details $uri 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "  FAILED: $($p.Label) pool (aws exit code $LASTEXITCODE)" -ForegroundColor Red; continue }
    Write-Host "  updated: $($p.Label) pool"
  }
} finally {
  if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  $clientSecret = $null
  $json = $null
}
Write-Host ""
Write-Host "Done. Test the Google sign-in on staging."
