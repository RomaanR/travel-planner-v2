<#
.SYNOPSIS
  Copies the owner-supplied secrets from a local .env file into AWS SSM Parameter Store
  (/travalbee/prod/<NAME>) WITHOUT ever printing a value.

.DESCRIPTION
  - Default is a DRY RUN: it prints, per name, whether the .env file has a value and whether the
    SSM parameter is still the Terraform placeholder (version 1) or already set (version > 1).
    Nothing is written.
  - -Apply writes the values. A parameter that is already set (version > 1) is skipped unless -Force.
  - Only the 16 names below are ever read from the file; every other line is ignored. ANTHROPIC_API_KEY
    is one of them (the app reads it only while LLM_PROVIDER=anthropic).
  - Values never go on the command line or to the console: each one is written to a temp file
    (no BOM, no trailing newline), passed to the AWS CLI as file://, and the file is deleted
    straight away.
  - Only non-secret facts are shown: the key mode prefix for Stripe and Clerk (test or live).

  Run it yourself in a normal PowerShell window (it needs your AWS login: `aws login`).

.EXAMPLE
  .\scripts\set-aws-secrets.ps1                      # dry run, reads .env.local
  .\scripts\set-aws-secrets.ps1 -Apply               # write the values
  .\scripts\set-aws-secrets.ps1 -EnvFile .env -Apply
#>
[CmdletBinding()]
param(
  [string]$EnvFile = ".env.local",
  [string]$Region  = "us-east-2",
  [string]$Prefix  = "/travalbee/prod",
  [switch]$Apply,
  [switch]$Force
)

$ErrorActionPreference = "Stop"

# Names the owner sets. CRON_SECRET, ITINERARY_SIGNING_SECRET, EMAIL_HASH_PEPPER, COGNITO_CLIENT_SECRET and
# ORIGIN_VERIFY are generated or written by Terraform and must NOT be set here. The two GOOGLE_OAUTH_* values are
# only read by scripts/set-google-idp.ps1 (they are not in the ECS task).
$Names = @(
  "DATABASE_URL", "DIRECT_URL",
  "STRIPE_SECRET_KEY", "STRIPE_PRICE_ID", "STRIPE_WEBHOOK_SECRET",
  "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
  "CLERK_SECRET_KEY", "CLERK_WEBHOOK_SECRET",
  "MAPS_SERVER_KEY", "ADMIN_USER_ID", "TRAVELPAYOUTS_MARKER", "ANTHROPIC_API_KEY",
  "GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "TURNSTILE_SECRET_KEY"
)

if (-not (Test-Path -LiteralPath $EnvFile)) { throw "File not found: $EnvFile" }

# --- parse the env file, keeping only the allowed names -------------------------------------
$values = @{}
foreach ($line in [System.IO.File]::ReadAllLines((Resolve-Path -LiteralPath $EnvFile))) {
  $l = $line.Trim()
  if ($l -eq "" -or $l.StartsWith("#")) { continue }
  if ($l.StartsWith("export ")) { $l = $l.Substring(7).Trim() }
  $eq = $l.IndexOf("=")
  if ($eq -lt 1) { continue }
  $k = $l.Substring(0, $eq).Trim()
  if ($Names -notcontains $k) { continue }
  $v = $l.Substring($eq + 1).Trim()
  if ($v.Length -ge 2 -and (($v.StartsWith('"') -and $v.EndsWith('"')) -or ($v.StartsWith("'") -and $v.EndsWith("'")))) {
    $v = $v.Substring(1, $v.Length - 2)
  } else {
    $hash = $v.IndexOf(" #")          # inline comment on an unquoted value
    if ($hash -ge 0) { $v = $v.Substring(0, $hash).TrimEnd() }
  }
  $values[$k] = $v
}

function Get-Mode([string]$v, [string]$testPrefix, [string]$livePrefix) {
  if ($v.StartsWith($testPrefix)) { return "test" }
  if ($v.StartsWith($livePrefix)) { return "LIVE" }
  return "unknown"
}

Write-Host ""
Write-Host ("Mode: " + $(if ($Apply) { "APPLY (writes to SSM)" } else { "DRY RUN (nothing is written)" }))
Write-Host "File: $EnvFile   Region: $Region   Prefix: $Prefix"
Write-Host ""

$todo = @()
foreach ($name in $Names) {
  $param = "$Prefix/$name"
  $ver = $null
  $raw = & aws ssm describe-parameters --region $Region --parameter-filters "Key=Name,Option=Equals,Values=$param" --query "Parameters[0].Version" --output text 2>$null
  if ($LASTEXITCODE -eq 0 -and $raw -and $raw -ne "None") { $ver = [int]$raw }

  $has = $values.ContainsKey($name) -and $values[$name] -ne "" -and $values[$name] -notmatch "^PLACEHOLDER"
  $ssmState = if ($null -eq $ver) { "missing in SSM" } elseif ($ver -le 1) { "placeholder" } else { "already set (v$ver)" }
  $fileState = if ($has) { "value found" } else { "NOT in file" }
  Write-Host ("{0,-28} file: {1,-12} SSM: {2}" -f $name, $fileState, $ssmState)

  if (-not $has) { continue }
  if ($null -eq $ver) { Write-Host "    -> skipped: parameter does not exist (run terraform first)"; continue }
  if ($ver -gt 1 -and -not $Force) { Write-Host "    -> skipped: already set (use -Force to overwrite)"; continue }
  $todo += $name
}

# --- warnings about modes (prefix only, never the value) -----------------------------------
Write-Host ""
if ($values.ContainsKey("STRIPE_SECRET_KEY")) {
  $m = Get-Mode $values["STRIPE_SECRET_KEY"] "sk_test_" "sk_live_"
  Write-Host "Stripe key mode: $m"
  if ($m -eq "LIVE") { Write-Host "  WARNING: staging would use LIVE Stripe. Prefer a test key until cutover." -ForegroundColor Yellow }
}
if ($values.ContainsKey("CLERK_SECRET_KEY")) {
  $m = Get-Mode $values["CLERK_SECRET_KEY"] "sk_test_" "sk_live_"
  Write-Host "Clerk key mode:  $m"
  if ($m -eq "LIVE") { Write-Host "  WARNING: the staging image is built with a pk_test publishable key; a live secret will not match it." -ForegroundColor Yellow }
}
if ($values.ContainsKey("DATABASE_URL")) {
  Write-Host "NOTE: DATABASE_URL gives staging access to that database. If it is the live one, staging can change real data."
}
Write-Host ""

if (-not $Apply) {
  Write-Host ("Dry run complete. Would write {0} parameter(s): {1}" -f $todo.Count, ($todo -join ", "))
  Write-Host "Re-run with -Apply to write them."
  return
}

if ($todo.Count -eq 0) { Write-Host "Nothing to write."; return }

# --- write ---------------------------------------------------------------------------------
$utf8 = New-Object System.Text.UTF8Encoding($false)
$written = 0
foreach ($name in $todo) {
  $tmp = [System.IO.Path]::Combine([System.IO.Path]::GetTempPath(), ("sw-" + [guid]::NewGuid().ToString("N")))
  try {
    [System.IO.File]::WriteAllText($tmp, $values[$name], $utf8)
    $uri = "file://" + ($tmp -replace "\\", "/")
    & aws ssm put-parameter --region $Region --name "$Prefix/$name" --type SecureString --overwrite --value $uri 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { Write-Host "  FAILED: $name (aws exit code $LASTEXITCODE)" -ForegroundColor Red; continue }
    Write-Host "  written: $name"
    $written++
  } finally {
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
  }
}
$values.Clear()
Write-Host ""
Write-Host "Done: $written of $($todo.Count) written. Tell Claude when finished; the task must be restarted to pick the values up."
