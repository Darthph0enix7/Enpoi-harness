#requires -Version 5.1
<#
Enpoi Harness Windows bootstrap (Windows PowerShell 5.1 and PowerShell 7).

Downloads the pinned official Node 24 zip, verifies its SHA-256, lays it out
under <Prefix>\runtime\node\<version>\node.exe, checks the VC++ runtime DLLs
the ONNX Runtime binding needs (and installs/warns clearly when missing),
fetches the Windows release zip (or uses -Source), and hands the rest of the
lifecycle to the cross-platform Node engine:

    node <tree>\scripts\lifecycle\cli.mjs install --source <tree> ...

The engine owns active.json, install-state.json, the shims (dsh.cmd, ds.cmd,
enpoi.cmd, dsh-peer.cmd), the User PATH entry and the Scheduled Task service.
This file is intentionally ASCII-only so Windows PowerShell 5.1 parses it
without a BOM.

Usage:
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File install.ps1
    [-Channel stable] [-Prefix DIR] [-DshHome DIR] [-BinDir DIR]
    [-NoService] [-NoTailnet] [-Source DIR_OR_ZIP] [-DryRun] [-NoPath] [-SkipVCRedist]
#>
param(
  [string]$Channel = 'stable',
  [string]$Prefix = '',
  [string]$DshHome = '',
  [string]$BinDir = '',
  [switch]$NoService,
  [switch]$NoTailnet,
  [string]$Source = '',
  [switch]$DryRun,
  [switch]$NoPath,
  [switch]$SkipVCRedist
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
try { $ProgressPreference = 'SilentlyContinue' } catch { }

# TLS 1.2 for Windows PowerShell 5.1 downloads.
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
} catch { }

$script:RepoOwner = 'Darthph0enix7'
$script:RepoName = 'enpoi-harness'
$script:Warnings = New-Object System.Collections.Generic.List[string]

function Add-WarningLine([string]$Text) {
  $script:Warnings.Add($Text) | Out-Null
  Write-Warning $Text
}

function Invoke-Download([string]$Url, [string]$Destination) {
  $parent = Split-Path -Parent $Destination
  if (-not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
  # Prefer Windows' built-in curl.exe (fast streaming, handles large archives).
  # PS 5.1 Invoke-WebRequest with default ProgressPreference stalls badly on
  # multi-hundred-MB downloads, so keep it as fallback with progress silenced.
  $curl = Get-Command curl.exe -ErrorAction SilentlyContinue
  if ($null -ne $curl) {
    & $curl.Source -fsSL --retry 3 --connect-timeout 15 --max-time 1800 $Url -o $Destination
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $Destination) -and (Get-Item -LiteralPath $Destination).Length -gt 0) {
      return
    }
    Remove-Item -LiteralPath $Destination -Force -ErrorAction SilentlyContinue
  }
  $prevProgress = $ProgressPreference
  $ProgressPreference = 'SilentlyContinue'
  try {
    Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination -TimeoutSec 600
  } catch {
    throw "download failed: $Url ($($_.Exception.Message))"
  } finally {
    $ProgressPreference = $prevProgress
  }
  if (-not (Test-Path -LiteralPath $Destination)) { throw "download produced no file: $Url" }
}

function Get-Sha256([string]$Path) {
  # Use .NET directly so SHA-256 works even when powershell.exe 5.1 is launched
  # from a pwsh 7 session whose PSModulePath hides Microsoft.PowerShell.Utility.
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $bytes = $sha.ComputeHash($stream)
    return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
    $sha.Dispose()
  }
}

function Assert-FileSha256([string]$Path, [string]$Expected, [string]$Label) {
  $actual = Get-Sha256 $Path
  if ($actual -ne $Expected.ToLowerInvariant()) {
    throw "$Label SHA-256 mismatch: expected $Expected, got $actual"
  }
}

# Pinned Node.js 24.22.3 defaults (from https://nodejs.org/dist/v24.22.3/SHASUMS256.txt).
# When scripts/install.sh sits next to this script its DSH_NODE_VERSION and
# Windows SHA-256 pins are read so the Unix and Windows installers stay aligned.
$NodeVersion = '24.22.3'
$ShaX64 = 'e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f'
$ShaArm64 = 'b3cc74a295b39d4f273271e96f58c06dd2b35757ca12abec64c7d0598b434f14'
$installSh = Join-Path $PSScriptRoot 'install.sh'
if (Test-Path -LiteralPath $installSh) {
  $text = Get-Content -LiteralPath $installSh -Raw
  $m = [regex]::Match($text, 'DSH_NODE_VERSION="\$\{DSH_NODE_VERSION:-([0-9]+\.[0-9]+\.[0-9]+)\}"')
  if ($m.Success) { $NodeVersion = $m.Groups[1].Value }
  $mx = [regex]::Match($text, '(?m)^[ \t]*win-x64\)\s+printf\s+''%s''\s+''([0-9a-fA-F]{64})''')
  if ($mx.Success) { $ShaX64 = $mx.Groups[1].Value.ToLowerInvariant() }
  $ma = [regex]::Match($text, '(?m)^[ \t]*win-arm64\)\s+printf\s+''%s''\s+''([0-9a-fA-F]{64})''')
  if ($ma.Success) { $ShaArm64 = $ma.Groups[1].Value.ToLowerInvariant() }
}

function Resolve-Architecture {
  $arch = $env:PROCESSOR_ARCHITECTURE
  if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
  if ($arch -eq 'ARM64') { return 'arm64' }
  return 'x64'
}

if ([string]::IsNullOrWhiteSpace($Prefix)) {
  if ($env:LOCALAPPDATA) { $Prefix = Join-Path $env:LOCALAPPDATA 'dsh' }
  else { $Prefix = Join-Path $env:USERPROFILE 'AppData\Local\dsh' }
}
if ([string]::IsNullOrWhiteSpace($DshHome)) {
  if ($env:DSH_HOME) { $DshHome = $env:DSH_HOME }
  else { $DshHome = Join-Path $env:USERPROFILE '.dsh' }
}
if ([string]::IsNullOrWhiteSpace($BinDir)) { $BinDir = Join-Path $Prefix 'bin' }

$arch = Resolve-Architecture
$nodeRoot = Join-Path $Prefix 'runtime\node'
$nodeDir = Join-Path $nodeRoot $NodeVersion
$nodeExe = Join-Path $nodeDir 'node.exe'

function Test-NodeRuntime([string]$Exe, [string]$Version) {
  if (-not (Test-Path -LiteralPath $Exe -PathType Leaf)) { return $false }
  try {
    $item = Get-Item -LiteralPath $Exe
    if ($item.Length -le 0) { return $false }
    $out = (& $Exe --version 2>$null | Out-String).Trim()
    return ($out -eq "v$Version")
  } catch {
    return $false
  }
}

function Ensure-NodeRuntime {
  # A new install cancels any pending post-uninstall runtime cleanup.
  $cleanupToken = Join-Path $Prefix 'runtime\.dsh-uninstall-token'
  if (Test-Path -LiteralPath $cleanupToken) {
    Remove-Item -LiteralPath $cleanupToken -Force -ErrorAction SilentlyContinue
  }
  $zipName = "node-v$NodeVersion-win-$arch.zip"
  $expected = $ShaX64
  if ($arch -eq 'arm64') { $expected = $ShaArm64 }
  $marker = Join-Path $nodeDir '.dsh-node-ok'
  $markerText = "$NodeVersion $arch $expected"
  # Re-check an existing runtime: a half-extracted or damaged node.exe must be
  # detected and replaced, not trusted just because the path exists.
  if (Test-NodeRuntime $nodeExe $NodeVersion) {
    try {
      if (-not (Test-Path -LiteralPath $nodeDir)) { New-Item -ItemType Directory -Path $nodeDir -Force | Out-Null }
      Set-Content -LiteralPath $marker -Value $markerText -Encoding ASCII
    } catch { }
    return $nodeExe
  }
  if (Test-Path -LiteralPath $nodeDir) {
    Write-Host "dsh: existing Node runtime at $nodeDir is incomplete or damaged; replacing it"
    Remove-Item -LiteralPath $nodeDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  $url = "https://nodejs.org/dist/v$NodeVersion/$zipName"
  $work = Join-Path $env:TEMP ("dsh-node-" + $PID)
  $zip = Join-Path $work $zipName
  $stageRoot = Join-Path $nodeRoot (".node-tmp-" + $PID)
  try {
    Write-Host "dsh: downloading Node.js $NodeVersion ($arch) from $url"
    Invoke-Download -Url $url -Destination $zip
    Assert-FileSha256 -Path $zip -Expected $expected -Label "Node.js $NodeVersion ($arch)"
    if (-not (Test-Path -LiteralPath $nodeRoot)) { New-Item -ItemType Directory -Path $nodeRoot -Force | Out-Null }
    if (Test-Path -LiteralPath $stageRoot) { Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue }
    $extract = Join-Path $stageRoot 'extract'
    Expand-ZipFast -ZipPath $zip -Destination $extract
    $inner = Join-Path $extract ("node-v$NodeVersion-win-$arch")
    $innerNode = Join-Path $inner 'node.exe'
    if (-not (Test-Path -LiteralPath $innerNode)) {
      $found = Get-ChildItem -LiteralPath $extract -Recurse -Filter 'node.exe' | Select-Object -First 1
      if ($null -eq $found) { throw "Node archive did not contain node.exe" }
      $inner = Split-Path -Parent $found.FullName
    }
    if (-not (Test-NodeRuntime (Join-Path $inner 'node.exe') $NodeVersion)) {
      throw "extracted Node runtime at $inner did not run as v$NodeVersion"
    }
    if (Test-Path -LiteralPath $nodeDir) { Remove-Item -LiteralPath $nodeDir -Recurse -Force }
    try {
      Move-Item -LiteralPath $inner -Destination $nodeDir -Force
    } catch {
      New-Item -ItemType Directory -Path $nodeDir -Force | Out-Null
      Copy-Item -Path (Join-Path $inner '*') -Destination $nodeDir -Recurse -Force
    }
    if (-not (Test-NodeRuntime $nodeExe $NodeVersion)) { throw "node.exe missing or not runnable after extraction at $nodeExe" }
    Set-Content -LiteralPath $marker -Value $markerText -Encoding ASCII
    # Best-effort compatibility link (runtime\node\current -> <version>); a junction
    # needs no administrator/Developer Mode and is never required by the engine.
    try {
      $current = Join-Path $nodeRoot 'current'
      if (Test-Path -LiteralPath $current) { Remove-Item -LiteralPath $current -Force -Recurse -ErrorAction SilentlyContinue }
      New-Item -ItemType Junction -Path $current -Target $nodeDir | Out-Null
    } catch { }
    return $nodeExe
  } finally {
    if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $stageRoot) { Remove-Item -LiteralPath $stageRoot -Recurse -Force -ErrorAction SilentlyContinue }
  }
}

function Test-VCRuntime([bool]$Install) {
  $sys32 = Join-Path $env:SystemRoot 'System32'
  $dlls = @('vcruntime140.dll', 'msvcp140.dll', 'vcruntime140_1.dll', 'msvcp140_1.dll')
  $missing = @()
  foreach ($dll in $dlls) {
    if (-not (Test-Path -LiteralPath (Join-Path $sys32 $dll))) { $missing += $dll }
  }
  if ($missing.Count -eq 0) { return $true }
  $list = ($missing -join ', ')
  if ($Install -and -not $SkipVCRedist) {
    $redistArch = 'x64'
    if ($arch -eq 'arm64') { $redistArch = 'arm64' }
    $redistUrl = "https://aka.ms/vs/17/release/vc_redist.$redistArch.exe"
    $isAdmin = $false
    try {
      $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
      $principal = New-Object Security.Principal.WindowsPrincipal($identity)
      $isAdmin = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { }
    if ($isAdmin) {
      $redist = Join-Path $env:TEMP ("vc_redist." + $redistArch + "." + $PID + ".exe")
      try {
        Write-Host "dsh: VC++ runtime missing ($list); installing Microsoft VC++ Redistributable ($redistArch)"
        Invoke-Download -Url $redistUrl -Destination $redist
        $p = Start-Process -FilePath $redist -ArgumentList '/install', '/quiet', '/norestart' -Wait -PassThru
        if ($p.ExitCode -eq 0 -or $p.ExitCode -eq 3010) {
          $stillMissing = @()
          foreach ($dll in $dlls) {
            if (-not (Test-Path -LiteralPath (Join-Path $sys32 $dll))) { $stillMissing += $dll }
          }
          if ($stillMissing.Count -eq 0) {
            Write-Host "dsh: VC++ runtime installed"
            return $true
          }
        }
        Add-WarningLine "VC++ Redistributable installer did not satisfy $list (exit $($p.ExitCode)); ONNX embeddings may fail until it is installed"
      } catch {
        Add-WarningLine "Could not install the VC++ runtime automatically: $($_.Exception.Message). Install $redistUrl manually; ONNX embeddings will fail without $list"
      } finally {
        if (Test-Path -LiteralPath $redist) { Remove-Item -LiteralPath $redist -Force -ErrorAction SilentlyContinue }
      }
    } else {
      Add-WarningLine "VC++ runtime DLL(s) missing: $list. ONNX embeddings will NOT load until the Microsoft VC++ Redistributable is installed (run this installer as administrator, or install $redistUrl manually and re-run). Continuing without embeddings."
    }
  } else {
    Add-WarningLine "VC++ runtime DLL(s) missing: $list. ONNX embeddings will NOT load until the Microsoft VC++ Redistributable is installed (https://aka.ms/vs/17/release/vc_redist.x64.exe)."
  }
  return $false
}

function Expand-ZipFast([string]$ZipPath, [string]$Destination) {
  if (-not (Test-Path -LiteralPath $Destination)) {
    New-Item -ItemType Directory -Path $Destination -Force | Out-Null
  }
  # Windows 10 1803+ and Windows 11 ship bsdtar at System32\tar.exe; it handles
  # ZIP64 (>65,535 entries), long paths, and extracts 50x faster than PS5.1 Expand-Archive.
  $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
  if (Test-Path -LiteralPath $tarExe) {
    & $tarExe -xf $ZipPath -C $Destination
    if ($LASTEXITCODE -eq 0) { return }
  }
  Expand-Archive -LiteralPath $ZipPath -DestinationPath $Destination -Force
}

function Resolve-SourceTree {
  if ([string]::IsNullOrWhiteSpace($Source)) {
    Write-Host "dsh: resolving the latest published Windows release asset"
    $apiUrl = "https://api.github.com/repos/$script:RepoOwner/$script:RepoName/releases/latest"
    $headers = @{ 'User-Agent' = 'dsh-install-ps1' }
    $release = Invoke-RestMethod -Uri $apiUrl -Headers $headers -UseBasicParsing -TimeoutSec 60
    $pattern = "-win32-$arch\.zip$"
    $asset = $null
    foreach ($candidate in $release.assets) {
      if ($candidate.name -match $pattern) { $asset = $candidate; break }
    }
    if ($null -eq $asset) {
      throw "the latest release ($($release.tag_name)) has no win32-$arch .zip asset yet; pass -Source <release.zip> or -Source <tree-dir>"
    }
    if ($release.tag_name) {
      $script:ReleaseVersion = ([string]$release.tag_name) -replace '^v', ''
    }
    $work = Join-Path $env:TEMP ("dsh-release-" + $PID)
    $script:TempWork = $work
    if (-not (Test-Path -LiteralPath $work)) { New-Item -ItemType Directory -Path $work -Force | Out-Null }
  $zip = Join-Path $work $asset.name
  Write-Host "dsh: downloading $($asset.name)"
  Invoke-Download -Url $asset.browser_download_url -Destination $zip
    # Verify against the release's .sha256 sidecar when it is present on the asset list.
    $sidecar = $null
    foreach ($candidate in $release.assets) {
      if ($candidate.name -eq ($asset.name + '.sha256')) { $sidecar = $candidate; break }
    }
    if ($null -ne $sidecar) {
      $shaFile = $zip + '.sha256'
      Invoke-Download -Url $sidecar.browser_download_url -Destination $shaFile
      $line = (Get-Content -LiteralPath $shaFile -Raw).Trim()
      $expected = ($line -split '\s+')[0].ToLowerInvariant()
      Assert-FileSha256 -Path $zip -Expected $expected -Label $asset.name
    } else {
      Add-WarningLine "release asset $($asset.name) has no .sha256 sidecar; the archive was not hash-verified"
    }
    $extract = Join-Path $work 'extract'
    Expand-ZipFast -ZipPath $zip -Destination $extract
    $top = Get-ChildItem -LiteralPath $extract -Directory | Select-Object -First 1
    if ($null -ne $top -and (Test-Path -LiteralPath (Join-Path $top.FullName 'package.json'))) { return $top.FullName }
    if (Test-Path -LiteralPath (Join-Path $extract 'package.json')) { return $extract }
    throw "release archive $($asset.name) did not contain a harness tree"
  }
  $resolved = $Source
  if (-not [System.IO.Path]::IsPathRooted($resolved)) { $resolved = Join-Path (Get-Location).Path $resolved }
  if (-not (Test-Path -LiteralPath $resolved)) { throw "-Source not found: $resolved" }
  $item = Get-Item -LiteralPath $resolved
  if ($item.PSIsContainer) {
    if (-not (Test-Path -LiteralPath (Join-Path $item.FullName 'package.json'))) {
      throw "-Source directory is not a harness tree (no package.json): $($item.FullName)"
    }
    return $item.FullName
  }
  $work = Join-Path $env:TEMP ("dsh-source-" + $PID)
  $script:TempWork = $work
  if (-not (Test-Path -LiteralPath $work)) { New-Item -ItemType Directory -Path $work -Force | Out-Null }
  if ($item.Name -match '\.zip$') {
    Expand-ZipFast -ZipPath $item.FullName -Destination $work
    $top = Get-ChildItem -LiteralPath $work -Directory | Select-Object -First 1
    if ($null -ne $top -and (Test-Path -LiteralPath (Join-Path $top.FullName 'package.json'))) { return $top.FullName }
    if (Test-Path -LiteralPath (Join-Path $work 'package.json')) { return $work }
    throw "-Source archive did not contain a harness tree"
  }
  if ($item.Name -match '\.(tar\.gz|tgz)$') {
    New-Item -ItemType Directory -Path $work -Force | Out-Null
    & tar.exe -xzf $item.FullName -C $work
    if ($LASTEXITCODE -ne 0) { throw "tar failed to extract $($item.FullName)" }
    $top = Get-ChildItem -LiteralPath $work -Directory | Select-Object -First 1
    if ($null -ne $top -and (Test-Path -LiteralPath (Join-Path $top.FullName 'package.json'))) { return $top.FullName }
    if (Test-Path -LiteralPath (Join-Path $work 'package.json')) { return $work }
    throw "-Source archive did not contain a harness tree"
  }
  throw "-Source must be a directory, .zip or .tar.gz: $resolved"
}

function Ensure-UserPath([string]$Entry) {
  try {
    $current = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($null -eq $current) { $current = '' }
    $parts = @($current -split ';' | Where-Object { $_ -ne '' })
    $trimmedEntry = $Entry.TrimEnd('\')
    $present = $false
    foreach ($part in $parts) {
      if ($part.TrimEnd('\') -ieq $trimmedEntry) { $present = $true; break }
    }
    if (-not $present) {
      $next = (($parts + $Entry) -join ';')
      [Environment]::SetEnvironmentVariable('Path', $next, 'User')
      Write-Host "dsh: added $Entry to the User PATH (open a new terminal to use it)"
    }
  } catch {
    Add-WarningLine "could not update the User PATH: $($_.Exception.Message)"
  }
}

function Main {
  Write-Host "dsh: Enpoi Harness Windows installer"
  Write-Host "  prefix:  $Prefix"
  Write-Host "  dsh home:$DshHome"
  Write-Host "  bin:     $BinDir"
  Write-Host "  node:    $NodeVersion ($arch)"
  Write-Host "  channel: $Channel"

  if ($DryRun) {
    Write-Host "dsh: dry run (no files written)"
    Write-Host "  would ensure runtime: $nodeExe"
    if ([string]::IsNullOrWhiteSpace($Source)) {
      Write-Host "  would download the latest win32-$arch release zip from GitHub"
    } else {
      Write-Host "  would use -Source $Source"
    }
    Write-Host "  would run: node <tree>\scripts\lifecycle\cli.mjs install --prefix `"$Prefix`" --dsh-home `"$DshHome`" --bin-dir `"$BinDir`" --channel $Channel --source <tree>"
    return 0
  }

  $node = Ensure-NodeRuntime
  $nodeVersion = (& $node --version).Trim()
  Write-Host "dsh: node ready at $node ($nodeVersion)"

  $vcOk = Test-VCRuntime $true

  $script:TempWork = $null
  $script:ReleaseVersion = $null
  $tree = Resolve-SourceTree
  try {
    Write-Host "dsh: release tree: $tree"
    $engine = Join-Path $tree 'scripts\lifecycle\cli.mjs'
    if (-not (Test-Path -LiteralPath $engine)) {
      throw "release tree is missing scripts\lifecycle\cli.mjs (not a Windows-capable build): $engine"
    }
    $engineArgs = @($engine, 'install', '--prefix', $Prefix, '--dsh-home', $DshHome, '--bin-dir', $BinDir, '--channel', $Channel, '--source', $tree)
    if (-not [string]::IsNullOrWhiteSpace($script:ReleaseVersion)) { $engineArgs += @('--version', $script:ReleaseVersion) }
    if ($NoService) { $engineArgs += '--no-service' }
    if ($NoTailnet) { $engineArgs += '--no-tailnet' }
    if ($NoPath) { $engineArgs += '--no-path' }
    & $node @engineArgs
    if ($LASTEXITCODE -ne 0) { throw "dsh lifecycle install failed (exit code $LASTEXITCODE)" }
  } finally {
    if (-not [string]::IsNullOrWhiteSpace($script:TempWork) -and (Test-Path -LiteralPath $script:TempWork)) {
      Remove-Item -LiteralPath $script:TempWork -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  if (-not $NoPath) { Ensure-UserPath $BinDir }

  $stateFile = Join-Path (Join-Path $Prefix 'harness') 'install-state.json'
  $versionText = '(unknown)'
  if (Test-Path -LiteralPath $stateFile) {
    try {
      $state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
      if ($state.version) { $versionText = [string]$state.version }
    } catch { }
  }
  $dshCmd = Join-Path $BinDir 'dsh.cmd'
  $cliVersion = ''
  if (Test-Path -LiteralPath $dshCmd) {
    try { $cliVersion = (& cmd.exe /d /c "`"$dshCmd`" --version" 2>$null | Out-String).Trim() } catch { $cliVersion = '' }
  }
  Write-Host ""
  Write-Host "dsh: installed $versionText"
  Write-Host "  prefix:   $Prefix"
  Write-Host "  shims:    $BinDir (dsh.cmd, ds.cmd, enpoi.cmd, dsh-peer.cmd)"
  Write-Host "  dsh home: $DshHome"
  if (-not [string]::IsNullOrWhiteSpace($cliVersion)) { Write-Host "  version:  $cliVersion" }
  if (-not $vcOk) {
    Write-Host "  NOTE:     VC++ runtime is incomplete; ONNX embeddings will fail until it is installed (see warning above)."
  }
  foreach ($w in $script:Warnings) {
    if ($w -notmatch 'VC\+\+') { Write-Host "  WARNING:  $w" }
  }
  Write-Host ""
  Write-Host "Next: open a new terminal and run: dsh doctor"
  Write-Host "      tailnet exposure is set up automatically when Tailscale is installed; check with: dsh tailscale status"
  return 0
}

try {
  $code = Main
  exit $code
} catch {
  [Console]::Error.WriteLine("dsh install failed: " + $_.Exception.Message)
  exit 1
}
