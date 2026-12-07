$ErrorActionPreference = "Stop"

$TargetDir = Join-Path $env:LOCALAPPDATA "rio"
New-Item -ItemType Directory -Force -Path $TargetDir | Out-Null
Copy-Item -Force -Path (Join-Path $PSScriptRoot "config.toml") -Destination (Join-Path $TargetDir "config.toml")
Write-Host "Rio config copied to $TargetDir\config.toml"
