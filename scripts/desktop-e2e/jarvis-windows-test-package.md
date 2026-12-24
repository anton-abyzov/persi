# Persi Jarvis on Windows: test package

The package for the parity run (increment 1954, T-20). The `jarvis-windows` workflow builds it from one commit: the desktop app for Windows x64 with Persi Jarvis turned on in that run's checkout only. The repository keeps the switch off.

It is a zipped app folder, not an installer. It runs from its folder, never installs, has no update feed and cannot replace or update an installed Persi. It is unsigned, never released or published, and kept as a workflow artifact for 7 days.

## What is in it

- `Persi-<version>-x64.zip` unpacks to `app\`: the app, with `resources\jarvis\persi-live-control.exe` and its two speech libraries.
- `jarvis-tests.zip` unpacks to `tests\`: Part A of the parity run, for a PC with no Rust and no checkout of the repository. `bin\desktop_*.exe` (one per `native/live-control-windows/tests/desktop_*.rs` file) and `bin\speech.exe` are the debug test executables the x64 job runs. `bin\persi-parity-scratch.exe` is the scratch window, compiled from `jarvis-windows-parity-scratch.cs`. `scripts\desktop-e2e\jarvis-windows-selftest.mjs` comes with the files it imports at their repository paths, and a `package.json` makes Node read them as modules.
- `jarvis-windows-test-package.ps1`, this guide, `commit.txt` and `SHA256SUMS.txt` stay at the top: the checker, the commit, and the SHA-256 of every file, `app/<path>` and `tests/<path>` included.

The tests stay apart from the app: nothing in `tests\` is part of the app the parity run tests. The self-test needs Node 22.20 or later on the PC; the test executables need the Microsoft Visual C++ runtime.

## Start the job

```sh
gh workflow run jarvis-windows.yml -R anton-abyzov/persi --ref <branch> -f test_package=true
gh run list -R anton-abyzov/persi --workflow jarvis-windows.yml --event workflow_dispatch --branch <branch> --limit 1
gh run watch <run-id> -R anton-abyzov/persi
```

The `Test package` job starts after the x64 helper job passes on the same commit. If that job fails, no package is built. The run summary shows the artifact name, the commit, the SHA-256 of `SHA256SUMS.txt` and the SHA-256 of the checker `jarvis-windows-test-package.ps1`.

## Download and verify

In PowerShell on the PC. Keep the folder path short: the app has deep paths.

```powershell
$run = <run-id>
$commit = "<full commit id from the run summary>"
$sumsHash = "<SHA-256 of SHA256SUMS.txt from the run summary>"
$checkerHash = "<SHA-256 of jarvis-windows-test-package.ps1 from the run summary>"
$dir = "C:\PersiJarvisTest\$run"
$checker = "$dir\jarvis-windows-test-package.ps1"
gh run download $run -R anton-abyzov/persi -n "persi-jarvis-windows-test-x64-$commit" -D $dir
$known = ((Get-FileHash -Algorithm SHA256 "$dir\SHA256SUMS.txt").Hash -eq $sumsHash) -and ((Get-FileHash -Algorithm SHA256 $checker).Hash -eq $checkerHash)
if ($known) { powershell -NoProfile -ExecutionPolicy Bypass -File $checker -Package $dir } else { "FAILED: SHA256SUMS.txt or the checker does not match the run summary" }
```

The checker runs only when `SHA256SUMS.txt` and the checker itself match the run summary, which comes from GitHub, not from the download. It checks both zips against `SHA256SUMS.txt`, unpacks them to `$dir\app` and `$dir\tests`, checks every file, prints `commit.txt` and ends with `OK`. On `FAILED`, delete the folder and do not run it. `-ExecutionPolicy Bypass` applies to that one command only. The same checker is at `scripts/desktop-e2e/jarvis-windows-test-package.ps1` in the commit, and the workflow runs it on every package it uploads.

## Run it with a private test home

In a new PowerShell window: set `<run-id>` again. The variables apply only to this window and what it starts, so the installed Persi's data and sessions stay untouched, and it can keep running. Nothing changes unless the checked app is there.

One per-user Windows setting is shared: starting the test build re-registers the `studio://` protocol handler (`HKCU\Software\Classes\studio`) to `C:\PersiJarvisTest\<run-id>\app\SpecWithCode.exe`, which `STUDIO_HOME`, `APPDATA` and `LOCALAPPDATA` do not isolate. After clean-up, restart the installed Persi to restore it (or back up `HKCU\Software\Classes\studio` to a file outside `C:\PersiJarvisTest\<run-id>` before launching with `reg export HKCU\Software\Classes\studio "$env:TEMP\persi-studio-protocol.reg"`).

```powershell
$dir = "C:\PersiJarvisTest\<run-id>"
if (Test-Path -LiteralPath "$dir\app\SpecWithCode.exe") {
  Get-ChildItem Env:STUDIO_* | Remove-Item
  $data = "$dir\data"
  $env:STUDIO_HOME = "$data\home"
  $env:APPDATA = "$data\AppData\Roaming"
  $env:LOCALAPPDATA = "$data\AppData\Local"
  $env:SPECWITHCODE_DISABLE_AUTO_UPDATE = "true"
  $env:STUDIO_PORT = "18319"
  New-Item -ItemType Directory -Force $env:STUDIO_HOME, $env:APPDATA, $env:LOCALAPPDATA | Out-Null
  & "$dir\app\SpecWithCode.exe"
} else { "Download and check the package first: $dir\app\SpecWithCode.exe is missing" }
```

- `STUDIO_HOME` is the Persi home: projects, threads, settings, keys, logs and the speech model. With an explicit home the app never attaches to the installed Persi or its service.
- `APPDATA` holds the app's Electron profile (`%APPDATA%\SpecWithCode`).
- `LOCALAPPDATA` holds the update cache, the `specwithcode` command folder and the Jarvis text window state.
- `STUDIO_PORT` keeps the test app off 8319, the installed app's usual port, even while the installed app is closed. Pick another port if something already listens on 18319.
- Leave `USERPROFILE` as it is, so provider sign-ins work.

The test home starts empty: add a model key or sign in, and download the speech model again (671,607,391 bytes). Settings > App > General shows the version `<x.y.z>-pr.jarvis-windows.<run>.g<commit>`. Apps Persi Jarvis starts from this window inherit the test `APPDATA`, so start an app yourself first when the test needs its real profile.

## Defender and Smart App Control

Defender stays on: add no exclusions and keep real-time protection on. Files from `gh run download` carry no download mark, so SmartScreen usually does not ask; if it does, choose More info > Run anyway. The whole package is unsigned, the app and everything in it, not only the helper. If Smart App Control is On (Windows Security > App & browser control), Windows blocks the app itself, so it does not start at all; that is not a Persi Jarvis gap. Do not turn it off for this test: stop and report it.

## Clean up

Quit the test app from its tray icon, then delete `C:\PersiJarvisTest\<run-id>`. That removes the package, its home and its profile.

Because launching the test build re-registered `HKCU\Software\Classes\studio` to the deleted test executable, restart the installed Persi after deleting `C:\PersiJarvisTest\<run-id>` so `studio://` deep links and sign-in callbacks point back to the installed app (or restore your backup with `reg import "$env:TEMP\persi-studio-protocol.reg"` and delete the `.reg` file). Windows keeps small records of its own, such as the test exe in the microphone privacy list, and provider CLIs keep any sessions the test started in their own folders.
