$ErrorActionPreference = "Stop"

$TargetDir = Join-Path $HOME ".pi\agent\extensions"

New-Item -ItemType Directory -Path $TargetDir -Force | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot "extensions\*.ts") -Destination $TargetDir -Force
Write-Host "Pi extensions copied to $TargetDir"
