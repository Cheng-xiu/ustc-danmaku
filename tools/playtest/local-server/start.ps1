# 本机备用服务器（PowerShell 5.1）。
# 用法：powershell -File tools/playtest/local-server/start.ps1 [-Port 8080] [-DataDir 目录] [-NoProvision]
param([int]$Port = 8080, [string]$DataDir = '', [switch]$NoProvision)
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
Set-Location $repo
$argList = @('tools/playtest/local-server/serve.mjs', '--port', "$Port")
if ($DataDir -ne '') { $argList += @('--data-dir', $DataDir) }
if ($NoProvision) { $argList += '--no-provision' }
& node @argList
exit $LASTEXITCODE
