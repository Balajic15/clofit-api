# Builds the API on this PC and installs it on the AWS Lightsail server.
# The server keeps the previous version and goes back to it if the new one fails its health check.
#
#   powershell -ExecutionPolicy Bypass -File deploy\aws\deploy.ps1 -Server 3.24.191.192
param(
  [Parameter(Mandatory = $true)][string]$Server,
  [string]$Key = "$HOME\.ssh\LightsailDefaultKey-ap-southeast-2.pem",
  [string]$User = 'ubuntu'
)
$ErrorActionPreference = 'Stop'
# This script lives in <api repo>\deploy\aws.
$api = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$archive = Join-Path $env:TEMP 'clofit-api.tgz'

Write-Host '== Checking and building'
Push-Location $api
try {
  npm run typecheck; if ($LASTEXITCODE -ne 0) { throw 'Type check failed' }
  npm test; if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
  npm run build; if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
} finally { Pop-Location }

Write-Host '== Packing'
if (Test-Path $archive) { Remove-Item $archive }
# Code only: never .env, node_modules or tests.
tar --no-fflags -czf $archive -C $api package.json package-lock.json dist deploy/aws/remote-update.sh deploy/aws/clofit-dispatch.service
if ($LASTEXITCODE -ne 0) { throw 'Packing failed' }

Write-Host "== Copying to $Server"
scp -i $Key $archive "${User}@${Server}:~/clofit-api.tgz"
if ($LASTEXITCODE -ne 0) { throw 'Copy failed' }

Write-Host '== Installing on the server'
# Install the update script from this archive first, so the server always runs the version in the repo.
ssh -i $Key "${User}@${Server}" 'tar -xzf ~/clofit-api.tgz -O deploy/aws/remote-update.sh > /tmp/clofit-remote-update.sh && sudo install -m 0755 /tmp/clofit-remote-update.sh /opt/clofit/remote-update.sh && sudo bash /opt/clofit/remote-update.sh /home/ubuntu/clofit-api.tgz'
if ($LASTEXITCODE -ne 0) { throw 'The server did not take the new version (it kept the old one if there was one)' }
Write-Host '== Done'
