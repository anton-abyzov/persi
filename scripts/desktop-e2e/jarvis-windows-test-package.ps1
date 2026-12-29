<#
.SYNOPSIS
Checks a Persi Jarvis on Windows test package before it runs (increment 1954).

.DESCRIPTION
Run it on the folder `gh run download` made for the jarvis-windows workflow's test package.
It checks every file at the top of that folder against SHA256SUMS.txt, unpacks the app zip into
<Package>\app and jarvis-tests.zip into <Package>\tests (neither may exist yet), and checks that
every unpacked file is listed with the same SHA-256 and that no listed file is missing. The tests
are Part A of the parity run: the desktop test executables, speech, the scratch window and the
self-test. It prints commit.txt and ends with "OK", or lists each difference and ends with
"FAILED" and exit code 1.

This script trusts SHA256SUMS.txt and itself: compare the SHA-256 of both with the run summary
first, as the guide's download step does.
Windows PowerShell 5.1 and PowerShell 7 both run it. The jarvis-windows workflow runs it on every
package it uploads. See scripts/desktop-e2e/jarvis-windows-test-package.md.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File .\jarvis-windows-test-package.ps1 -Package C:\PersiJarvisTest\12345
#>
param(
  [Parameter(Mandatory = $true)]
  [string] $Package
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

function Get-Sha256([string] $Path) {
  return (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
}

function Stop-Check([System.Collections.Generic.List[string]] $Failures) {
  foreach ($failure in $Failures) { Write-Host "  $failure" }
  Write-Host "FAILED: $($Failures.Count) difference(s). Do not run this package."
  exit 1
}

# Unpacks one zip of the package into <Package>\<Folder> and checks every file against the
# `<Folder>/` lines of SHA256SUMS.txt, both ways.
function Test-Unpacked([string] $Root, [string] $Zip, [string] $Folder, [hashtable] $Listed, [System.Collections.Generic.List[string]] $Failures) {
  $destination = Join-Path $Root $Folder
  [System.IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $Root $Zip), $destination)
  $seen = @{}
  $prefix = $destination.Length + 1
  foreach ($file in Get-ChildItem -LiteralPath $destination -Recurse -File -Force) {
    $relative = $file.FullName.Substring($prefix).Replace('\', '/')
    $seen[$relative] = $true
    if (-not $Listed.ContainsKey($relative)) { $Failures.Add("not listed: $Folder/$relative"); continue }
    if ((Get-Sha256 $file.FullName) -ne $Listed[$relative]) { $Failures.Add("changed: $Folder/$relative") }
  }
  foreach ($relative in @($Listed.Keys)) {
    if (-not $seen.ContainsKey($relative)) { $Failures.Add("missing: $Folder/$relative") }
  }
}

try {
  $root = (Resolve-Path -LiteralPath $Package).ProviderPath.TrimEnd('\')
  $sums = Join-Path $root 'SHA256SUMS.txt'
  if (-not (Test-Path -LiteralPath $sums -PathType Leaf)) {
    Write-Host "FAILED: $sums is missing."
    exit 1
  }

  $failures = New-Object 'System.Collections.Generic.List[string]'
  $top = @{}
  $app = @{}
  $tests = @{}
  foreach ($line in Get-Content -LiteralPath $sums -Encoding UTF8) {
    if ($line -eq '') { continue }
    if ($line -notmatch '^([0-9a-f]{64})  (.+)$') {
      $failures.Add("unreadable line in SHA256SUMS.txt: $line")
      continue
    }
    $hash = $Matches[1]
    $name = $Matches[2]
    if ($name.StartsWith('app/')) {
      $relative = $name.Substring(4)
      if ($app.ContainsKey($relative)) { $failures.Add("listed twice: $name") }
      $app[$relative] = $hash
    } elseif ($name.StartsWith('tests/')) {
      $relative = $name.Substring(6)
      if ($tests.ContainsKey($relative)) { $failures.Add("listed twice: $name") }
      $tests[$relative] = $hash
    } elseif ($name.Contains('/') -or $name.Contains('\')) {
      $failures.Add("unexpected path in SHA256SUMS.txt: $name")
    } else {
      if ($top.ContainsKey($name)) { $failures.Add("listed twice: $name") }
      $top[$name] = $hash
    }
  }

  $zips = @($top.Keys | Where-Object { $_ -like 'Persi-*.zip' })
  if ($zips.Count -ne 1) { $failures.Add("SHA256SUMS.txt lists $($zips.Count) Persi-*.zip files, expected 1") }
  if ($app.Count -eq 0) { $failures.Add('SHA256SUMS.txt lists no app files') }
  if (-not $top.ContainsKey('jarvis-tests.zip')) { $failures.Add('SHA256SUMS.txt does not list jarvis-tests.zip') }
  if ($tests.Count -eq 0) { $failures.Add('SHA256SUMS.txt lists no test files') }
  foreach ($name in @($top.Keys)) {
    $path = Join-Path $root $name
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { $failures.Add("missing: $name"); continue }
    if ((Get-Sha256 $path) -ne $top[$name]) { $failures.Add("changed: $name") }
  }
  foreach ($item in Get-ChildItem -LiteralPath $root -Force) {
    if ($item.PSIsContainer) { $failures.Add("unexpected folder: $($item.Name) (check a fresh download in a new folder)"); continue }
    if ($item.Name -ne 'SHA256SUMS.txt' -and -not $top.ContainsKey($item.Name)) { $failures.Add("not listed: $($item.Name)") }
  }
  # Nothing is unpacked from a zip that does not match.
  if ($failures.Count -gt 0) { Stop-Check $failures }

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  Test-Unpacked $root $zips[0] 'app' $app $failures
  Test-Unpacked $root 'jarvis-tests.zip' 'tests' $tests $failures
  if ($failures.Count -gt 0) { Stop-Check $failures }

  $commit = Join-Path $root 'commit.txt'
  if (Test-Path -LiteralPath $commit -PathType Leaf) {
    foreach ($line in Get-Content -LiteralPath $commit -Encoding UTF8) { Write-Host $line }
  }
  Write-Host "OK: $($zips[0]) with its $($app.Count) files and jarvis-tests.zip with its $($tests.Count) files match SHA256SUMS.txt. The app is $root\app\SpecWithCode.exe; the tests are in $root\tests."
  exit 0
} catch {
  Write-Host "FAILED: $($_.Exception.Message)"
  exit 1
}
