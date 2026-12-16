param([switch]$Uninstall)
$ErrorActionPreference = "Stop"
$pluginName = "antigravity-pi"
$sourceDir = $PSScriptRoot
$targetDir = Join-Path $HOME ".gemini\config\plugins\$pluginName"

if ($Uninstall) {
  if (Test-Path -LiteralPath $targetDir) {
    Remove-Item -LiteralPath $targetDir -Recurse -Force
    Write-Host "Uninstalled $pluginName from $targetDir" -ForegroundColor Green
  } else {
    Write-Host "$pluginName is not installed at $targetDir" -ForegroundColor Yellow
  }
  exit 0
}

$pluginsRoot = Split-Path -Parent $targetDir
if (-not (Test-Path -LiteralPath $pluginsRoot)) { New-Item -ItemType Directory -Path $pluginsRoot -Force | Out-Null }
if (-not (Test-Path -LiteralPath $targetDir)) { New-Item -ItemType Directory -Path $targetDir -Force | Out-Null }

foreach ($legacy in @("mcp_config.json", "src\mcp-server.mjs")) {
  $p = Join-Path $targetDir $legacy
  if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue }
}

$items = @("plugin.json", "package.json", "README.md", "rules", "src", "skills", "sidecars")
foreach ($item in $items) {
  $src = Join-Path $sourceDir $item
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination $targetDir -Recurse -Force
  }
}
Write-Host "Installed/Updated $pluginName in $targetDir" -ForegroundColor Green
