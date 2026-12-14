param(
  [string]$Message,
  [string[]]$Include,
  [string[]]$PushArgs
)

$ErrorActionPreference = 'Stop'

$gitExe = (Get-Command git.exe -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source)
if (-not $gitExe) {
  $gitExe = 'C:\Program Files\Git\cmd\git.exe'
}
if (-not (Test-Path $gitExe)) {
  throw 'git.exe not found.'
}

$repoRoot = (& $gitExe rev-parse --show-toplevel 2>$null).Trim()
if (-not $repoRoot) {
  throw 'Not inside a Git repository.'
}
Set-Location $repoRoot

$branch = (& $gitExe branch --show-current).Trim()
if ($branch -ne 'main') {
  throw "Expected branch 'main', but currently on '$branch'. Aborting safe sync."
}

$upstream = (& $gitExe rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>$null).Trim()
if ($upstream -ne 'origin/main') {
  throw "Branch 'main' is not tracking 'origin/main' (found '$upstream')."
}

Write-Host "Repository : $repoRoot"
Write-Host "Branch     : $branch -> $upstream"
Write-Host "Fetching latest remote state from origin..."
& $gitExe fetch origin --prune
if ($LASTEXITCODE -ne 0) {
  throw "git fetch failed. Check network or authentication without modifying credentials."
}

# Conflict / non-fast-forward guard
$aheadBehind = (& $gitExe rev-list --left-right --count origin/main...HEAD).Trim() -split '\s+'
$behindCount = [int]$aheadBehind[0]
$aheadCount = [int]$aheadBehind[1]
if ($behindCount -gt 0) {
  Write-Warning "origin/main is ahead of local main by $behindCount commit(s). Pull/merge safely before pushing; no force-push will be performed."
  exit 1
}

function Test-SensitivePath([string]$p) {
  $norm = $p -replace '\\', '/'
  return (
    $norm -match '(^|/)\.env($|\.| )' -or
    $norm -match '\.(pem|key|pfx|p12)$' -or
    $norm -match '(^|/)(secrets?|credentials?)(\.|/|$)'
  )
}

function Parse-PorcelainLine([string]$line) {
  if ($line.Length -lt 4) { return $null }
  $xy = $line.Substring(0, 2)
  $rawPath = $line.Substring(3).Trim()
  if ($rawPath.StartsWith('"') -and $rawPath.EndsWith('"')) {
    $rawPath = $rawPath.Substring(1, $rawPath.Length - 2)
  }
  if ($rawPath -match ' -> (.+)$') {
    $rawPath = $Matches[1].Trim('"')
  }
  $kind = if ($xy -eq '??') { 'Untracked' }
          elseif ($xy -match 'D') { 'Deleted' }
          else { 'Modified' }
  return [PSCustomObject]@{
    Code = $xy
    Kind = $kind
    Path = ($rawPath -replace '\\', '/')
  }
}

# Load persistent exclusions from .git-sync-exclude
$excludeFile = Join-Path $repoRoot '.git-sync-exclude'
$persistentExcludes = @()
if (Test-Path $excludeFile) {
  $persistentExcludes = Get-Content $excludeFile | ForEach-Object {
    $_.Trim()
  } | Where-Object {
    $_ -ne '' -and -not $_.StartsWith('#')
  } | ForEach-Object {
    ($_ -replace '\\', '/').TrimEnd('/')
  }
}

$includeOverrides = @()
if ($Include -and $Include.Count -gt 0) {
  $includeOverrides = $Include | ForEach-Object { $_ -split ',' } | ForEach-Object { ($_.Trim() -replace '\\', '/').TrimEnd('/') } | Where-Object { $_ -ne '' }
}

$rawLines = & $gitExe status --porcelain=v1 -uall
$blockedSensitive = @()
$protectedSkipped = @()
$selected = @()

foreach ($ln in $rawLines) {
  if ([string]::IsNullOrWhiteSpace($ln)) { continue }
  $item = Parse-PorcelainLine $ln
  if (-not $item) { continue }

  if (Test-SensitivePath $item.Path) {
    $blockedSensitive += $item
    continue
  }

  $isOverridden = $false
  foreach ($ov in $includeOverrides) {
    if ($item.Path -eq $ov -or $item.Path.StartsWith("$ov/")) {
      $isOverridden = $true
      break
    }
  }

  $isProtected = $false
  if (-not $isOverridden) {
    foreach ($ex in $persistentExcludes) {
      if ($item.Path -eq $ex -or $item.Path.StartsWith("$ex/")) {
        $isProtected = $true
        break
      }
    }
  }

  if ($isProtected) {
    $protectedSkipped += $item
  } else {
    $selected += $item
  }
}

if ($blockedSensitive.Count -gt 0) {
  Write-Host "`n[Blocked Sensitive Files - Never Auto-Staged]" -ForegroundColor Yellow
  foreach ($s in $blockedSensitive) {
    Write-Host "  [BLOCKED] $($s.Path)" -ForegroundColor Yellow
  }
}

if ($protectedSkipped.Count -gt 0) {
  Write-Host "`n[Protected Unrelated Files Skipped (.git-sync-exclude)]" -ForegroundColor DarkGray
  foreach ($p in $protectedSkipped) {
    Write-Host "  [SKIP] ($($p.Kind)) $($p.Path)" -ForegroundColor DarkGray
  }
}

if ($selected.Count -eq 0 -and $aheadCount -eq 0) {
  Write-Host "`nRepository is already synchronized with origin/main (no intended changes to push)."
  exit 0
}

if ($selected.Count -gt 0) {
  Write-Host "`n=== Selected Files for Synchronization ===" -ForegroundColor Green
  foreach ($sel in $selected) {
    Write-Host "  + [$($sel.Kind)] $($sel.Path)" -ForegroundColor Green
  }

  $confirm = Read-Host "`nProceed with commit and push? (y/N)"
  if ($confirm.Trim().ToLowerInvariant() -notin @('y', 'yes')) {
    Write-Host "Aborted by user. Local files remain untouched."
    exit 0
  }

  $pathsToAdd = @($selected | ForEach-Object { $_.Path })
  & $gitExe add -- @pathsToAdd
  if ($LASTEXITCODE -ne 0) {
    throw "git add failed."
  }

  if ([string]::IsNullOrWhiteSpace($Message)) {
    $names = @($selected | ForEach-Object { Split-Path $_.Path -Leaf })
    $preview = ($names | Select-Object -First 4) -join ', '
    if ($names.Count -gt 4) { $preview += ", +$($names.Count - 4) more" }
    $Message = "Sync $($selected.Count) file(s): $preview"
  }

  & $gitExe commit -m $Message
  if ($LASTEXITCODE -ne 0) {
    throw "git commit failed. No push was performed."
  }
}

Write-Host "`nPushing to origin main..."
if ($PushArgs -and $PushArgs.Count -gt 0) {
  & $gitExe push @PushArgs
} else {
  & $gitExe push origin main
}
if ($LASTEXITCODE -ne 0) {
  throw "git push failed. Resolve any remote conflict safely without force-pushing."
}

$localHead = (& $gitExe rev-parse HEAD).Trim()
$remoteHead = (& $gitExe rev-parse origin/main).Trim()
Write-Host "`nLocal HEAD  : $localHead"
Write-Host "origin/main : $remoteHead"
if ($localHead -eq $remoteHead) {
  Write-Host "Synchronized: local main matches origin/main." -ForegroundColor Green
} else {
  Write-Warning "Local HEAD and origin/main do not match!"
  exit 1
}
