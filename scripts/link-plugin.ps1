param([switch]$Remove)
$ErrorActionPreference = "Stop"
$repoRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot "..")).Path
$pluginsDir = [IO.Path]::GetFullPath((Join-Path $env:USERPROFILE ".gemini\config\plugins"))
$targetDir = Join-Path $pluginsDir "superagent"
$prefix = $targetDir + "\"

function Assert-LocalPath([string]$candidate, [switch]$AllowRootLink) {
  $full = [IO.Path]::GetFullPath($candidate)
  if ($full -ne $targetDir -and !$full.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase)) {
    throw "Outside plugin installation: $candidate"
  }
  foreach ($data in @($env:SUPERAGENT_DATA_DIR,$env:PLUGIN_DATA)) {
    if (!$data) { continue }
    $dataDir = [IO.Path]::GetFullPath($data).TrimEnd('\')
    if ($dataDir -eq $targetDir -or $dataDir.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -or
        $targetDir.StartsWith($dataDir + '\',[StringComparison]::OrdinalIgnoreCase)) { throw "Plugin data overlaps installation: $dataDir" }
  }
  for ($p=$full; $p; $p=[IO.Path]::GetDirectoryName($p)) {
    $entry = Get-Item -LiteralPath $p -Force -ErrorAction SilentlyContinue
    if ($AllowRootLink -and $p -eq $targetDir) { continue }
    if ($entry -and ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
      throw "Refusing to traverse link: $p"
    }
  }
}
$release = @("plugin.json","mcp_config.json","hooks.json","assets\logo.svg","rules\AGENTS.md",
  "skills\superagent\SKILL.md","skills\superagent\references\gemini-worker.md","skills\superagent\references\report.md",
  "sidecars\completion-notifier\sidecar.json","dist\server\index.js","dist\server\index.js.map",
  "dist\server\worker-output.schema.json","dist\sidecars\completion-notifier.js","dist\hooks\orchestrator-guard.js","dist\ui\console.html")
if (!$Remove) { foreach ($rel in $release) {
  if (!(Test-Path -LiteralPath (Join-Path $repoRoot $rel) -PathType Leaf)) { throw "Missing release file: $rel" }
} }
Assert-LocalPath $targetDir -AllowRootLink
# Detach only the legacy installation junction, without traversing its target.
$rootEntry = Get-Item -LiteralPath $targetDir -Force -ErrorAction SilentlyContinue
if ($rootEntry -and ($rootEntry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
  [IO.Directory]::Delete($targetDir)
}
Assert-LocalPath $targetDir
function Installed-Files([string]$dir) {
  foreach ($entry in Get-ChildItem -LiteralPath $dir -Force) {
    Assert-LocalPath $entry.FullName
    if ($entry.PSIsContainer) { Installed-Files $entry.FullName }
    else { $entry.FullName }
  }
}
if ($Remove) {
  if (Test-Path -LiteralPath $targetDir) {
    $null = @(Installed-Files $targetDir)
    Remove-Item -LiteralPath $targetDir -Recurse -Force
  }
  Write-Output "Removed $targetDir"
  exit 0
}
$oldWaiter = Join-Path $targetDir "agents\superagent-codex-waiter.md"
foreach ($rel in @("skills\superagent-orchestrator\SKILL.md","skills\superagent-orchestrator\references\gemini-worker.md","skills\superagent-orchestrator\references\report.md")) {
  $obsolete = Join-Path $targetDir $rel
  Assert-LocalPath $obsolete
  if (Test-Path -LiteralPath $obsolete -PathType Leaf) { Remove-Item -LiteralPath $obsolete -Force }
}
Assert-LocalPath $oldWaiter
if (Test-Path -LiteralPath $oldWaiter -PathType Leaf) { Remove-Item -LiteralPath $oldWaiter -Force }
if (Test-Path -LiteralPath $targetDir) {
  foreach ($file in Installed-Files $targetDir) {
    if ($release -notcontains $file.Substring($prefix.Length)) { Write-Warning "Retained old file: $file" }
  }
}
foreach ($rel in $release) {
  $dest = Join-Path $targetDir $rel
  Assert-LocalPath $dest
  [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest)) | Out-Null
  try { [IO.File]::Copy((Join-Path $repoRoot $rel),$dest,$true) }
  catch {
    [Console]::Error.WriteLine("Copy failed at $dest")
    throw
  }
}
Write-Output "Synced SuperAgent plugin runtime bundle to: $targetDir"
