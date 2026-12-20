# GpuViewR Agent installer: Windows (NVIDIA + AMD/Intel via PDH)
#
# ASCII only: Windows PowerShell 5.1 reads a downloaded script as ANSI, and
# some UTF-8 characters then end a string.
#
# Hub URL is substituted at the time the hub serves this script,
# so the version you fetched with iwr already knows where to call
# home. Re-running the installer is safe: it re-downloads the
# bundle and re-renders the scheduled task + env file.
#
# Usage A (recommended: paste the one-liner from the hub UI):
#   Set-ExecutionPolicy Bypass -Scope Process -Force
#   $env:GPVR_HUB_URL = '__HUB_URL__'
#   $env:GPVR_TOKEN   = '<host_id>.<secret>'
#   iex (iwr "$env:GPVR_HUB_URL/install.ps1" -UseBasicParsing).Content
#
# Usage B (download then run with explicit params):
#   iwr __HUB_URL__/install.ps1 -OutFile install.ps1
#   .\install.ps1 -Url __HUB_URL__ -Token <host_id>.<secret>
#
# Uninstall:
#   .\install.ps1 -Uninstall
#
# The agent runs as LOCAL SERVICE, an account with almost no rights. It cannot
# read the command line of other users' processes, so some model names may be
# missing from the process list. -AsSystem runs it as SYSTEM, as before v0.19.
#
# -AllowHttp accepts an http:// hub URL (nothing is encrypted).
#
# Requirements: Windows 10 1709+ / Win11, Node.js 22+.
#   - NVIDIA: nvidia-smi.exe in PATH (ships with the driver). Full
#     telemetry (util, VRAM, temp, power, freq, PCIe RX/TX).
#   - AMD / Intel iGPU / Arc: no vendor CLI needed. The agent falls back
#     to Windows Performance Data Helper (PDH) counters: same source
#     Task Manager uses. Limited telemetry (util + VRAM only).

param(
  [string]$Url     = $env:GPVR_HUB_URL,
  [string]$Token   = $env:GPVR_TOKEN,
  [string]$Pin     = '',
  [int]   $TickMs  = 1000,
  [string]$Features = 'gpu,processes',
  [switch]$AllowHttp,
  [switch]$NoHubUpdate,
  [switch]$AsSystem,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'

$InstallDir = "$env:ProgramData\GpuViewR-Agent"
$BinPath    = Join-Path $InstallDir 'agent.mjs'
$EnvPath    = Join-Path $InstallDir 'agent.env.ps1'
$LauncherPs = Join-Path $InstallDir 'launcher.ps1'
$TaskName   = 'GpuViewR Agent'

function Die($msg)  { Write-Host "x $msg" -ForegroundColor Red; exit 1 }
function Ok($msg)   { Write-Host "+ $msg" -ForegroundColor Green }
function Say($msg)  { Write-Host "  $msg" }

# ----------------------------------------------------------------------
# Preflight
# ----------------------------------------------------------------------
if (-not $IsWindows -and $PSVersionTable.Platform -and $PSVersionTable.Platform -ne 'Win32NT') {
  Die "This installer runs on Windows only. Use install.sh for Linux."
}

# Elevation check: Register-ScheduledTask + write to ProgramData both
# need admin. Fail fast with a helpful message instead of a cryptic
# Access Denied halfway through.
$principal = [Security.Principal.WindowsPrincipal]::new(
  [Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  Die "Must run as Administrator. Right-click PowerShell -> Run as administrator, then paste the install command again."
}

# ----------------------------------------------------------------------
# Uninstall path: handled BEFORE arg validation so users can clean up
# even if they no longer have a valid token.
# ----------------------------------------------------------------------
if ($Uninstall) {
  Say "Uninstalling GpuViewR Agent..."
  # Same Stop-then-kill-leaked-children dance as the re-install
  # path below: without it the agent.log file under $InstallDir
  # may be locked by a leaked node.exe and Remove-Item fails.
  try { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue } catch {}
  try {
    Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='powershell.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.ExecutablePath -like "*$InstallDir*" -or $_.CommandLine -like "*$InstallDir*" } |
      ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {} }
  } catch {}
  Start-Sleep -Milliseconds 800
  try { Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue } catch {}
  if (Test-Path $InstallDir) { Remove-Item -Recurse -Force $InstallDir }
  Ok "Removed."
  exit 0
}

# ----------------------------------------------------------------------
# Validate args
# ----------------------------------------------------------------------
if (-not $Url)   { Die "Missing -Url (or `$env:GPVR_HUB_URL). Use the URL printed by the hub UI." }
if (-not $Token) { Die "Missing -Token (or `$env:GPVR_TOKEN). Get it from the hub's 'Add Host' modal: shown once." }

if ($Token -notmatch '\.') {
  Die "Invalid -Token: missing '.'. Expected <host_id>.<secret> from the hub UI. Got: $Token"
}
$dot      = $Token.IndexOf('.')
$HostId   = $Token.Substring(0, $dot)
$Secret   = $Token.Substring($dot + 1)
# Tolerate a "gpvr_" prefix if the user pasted the whole composite.
if ($HostId.StartsWith('gpvr_')) { $HostId = $HostId.Substring(5) }
if (-not $HostId -or -not $Secret) {
  Die "Invalid -Token (parsed host_id=<$HostId>, secret=<...$($Secret.Length) chars>)."
}

# ----------------------------------------------------------------------
# Node 22+: auto-install via winget when missing or too old.
#
# Mirrors install.sh.tpl's NodeSource auto-install: the user should not
# have to manually grab Node before re-running the installer. winget is
# built-in on Win10 1809+ and Win11 (App Installer); older SKUs fall
# back to the "go to nodejs.org" error.
#
# After install, the new node.exe path isn't in $env:Path of the current
# session yet: refresh from the registry so subsequent Get-Command
# calls (and the `node -v` exec) find it without requiring a logoff.
# ----------------------------------------------------------------------
function Refresh-Path {
  $env:Path = [System.Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' +
              [System.Environment]::GetEnvironmentVariable('Path', 'User')
}

function Get-NodeMajor {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if (-not $cmd) { return $null }
  try {
    $ver = (& node -v 2>$null) -replace '^v',''
    return @{ Command = $cmd; Version = $ver; Major = [int]($ver.Split('.')[0]) }
  } catch { return $null }
}

$node = Get-NodeMajor
if (-not $node -or $node.Major -lt 22) {
  $reason = if (-not $node) { 'not found' } else { "v$($node.Version) is too old (need 22+)" }
  Say "Node.js $reason, attempting auto-install via winget..."

  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if (-not $winget) {
    Die "Node.js 22+ not found and winget is not available on this system. Install Node.js LTS from https://nodejs.org/en/download (the .msi installer) then re-run this script."
  }

  # `winget install` exits 0 on success, non-zero on failure. Source +
  # package agreements are auto-accepted so the install is non-interactive.
  # OpenJS.NodeJS.LTS pulls the current Node LTS major (22.x as of writing,
  # bumps automatically when winget's repo advances).
  & winget install --id OpenJS.NodeJS.LTS --silent `
    --accept-source-agreements --accept-package-agreements
  $wingetExit = $LASTEXITCODE
  if ($wingetExit -ne 0) {
    Die "winget install OpenJS.NodeJS.LTS failed (exit $wingetExit). Install Node.js 22+ manually from https://nodejs.org/en/download then re-run this script."
  }

  Refresh-Path
  $node = Get-NodeMajor
  if (-not $node -or $node.Major -lt 22) {
    Die "winget reported success but node.exe is still missing from PATH. Reopen PowerShell as Administrator and re-run this script."
  }
  Ok "Node.js v$($node.Version) installed via winget at $($node.Command.Path)"
} else {
  Ok "Node.js v$($node.Version) at $($node.Command.Path)"
}

if (-not $AsSystem -and $node.Command.Path -like "$env:SystemDrive\Users\*") {
  Die "Node.js is installed for one user only ($($node.Command.Path)): the agent's account can't run it. Install it for all users (.msi from https://nodejs.org/en/download), or re-run with -AsSystem."
}

# ----------------------------------------------------------------------
# GPU backend detection: informational only, the agent's resolveVendor
# does the real probing at boot.
#   - nvidia-smi.exe found -> NVIDIA collector (full telemetry).
#   - nvidia-smi.exe missing -> PDH counter collector (works for AMD,
#     Intel iGPU/Arc, and even NVIDIA boxes without the driver tools).
#     Util % + VRAM only: no temp/power/freq/PCIe.
# ----------------------------------------------------------------------
# Quadro / RTX Enterprise and older "Standard" drivers put nvidia-smi.exe
# in the NVSMI folder instead of System32 (not on PATH); the agent looks
# there too, so check the same place here.
$smiPath = (Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue).Path
$nvsmi = Join-Path $env:ProgramFiles 'NVIDIA Corporation\NVSMI\nvidia-smi.exe'
if (-not $smiPath -and (Test-Path $nvsmi)) { $smiPath = $nvsmi }
if ($smiPath) {
  $gpuName = (& $smiPath --query-gpu=name --format=csv,noheader 2>$null | Select-Object -First 1)
  Ok "nvidia-smi.exe at ${smiPath}: $gpuName (full telemetry)"
} else {
  Say "No nvidia-smi.exe found (PATH or NVSMI folder): the agent will use Windows PDH counters."
  Say "Works for AMD / Intel / NVIDIA-without-tools. Reports util % + VRAM (no temp/power/fan)."
}

# ----------------------------------------------------------------------
# Install dir + bundle download
# ----------------------------------------------------------------------
if (-not (Test-Path $InstallDir)) {
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
}

# Replaces owner and permissions: SYSTEM and Administrators in full, plus
# $TaskRights for the agent's task. Everything is written as SIDs, because
# resolving account names fails on some domain, VPN or localized machines.
# The task has its own SID, so other LOCAL SERVICE programs get nothing.
$TaskSid = $null
if (-not $AsSystem) {
  $TaskSid = [regex]::Match((& schtasks.exe /showsid /tn $TaskName | Out-String), 'S-1-5-87-[\d-]+').Value
  if (-not $TaskSid) { Die "Can't compute the security identifier of the task. Re-run with -AsSystem to run the agent as SYSTEM." }
}
function Protect-Path([string]$Path, [string]$TaskRights) {
  $isDir = Test-Path $Path -PathType Container
  $inherit = if ($isDir) { 'OICI' } else { '' }
  $sddl = "O:BAG:BAD:P(A;$inherit;FA;;;SY)(A;$inherit;FA;;;BA)"
  if ($TaskSid) { $sddl += "(A;$inherit;$TaskRights;;;$TaskSid)" }
  $acl = if ($isDir) { New-Object Security.AccessControl.DirectorySecurity } else { New-Object Security.AccessControl.FileSecurity }
  $acl.SetSecurityDescriptorSddlForm($sddl)
  try { Set-Acl -Path $Path -AclObject $acl } catch { Die "Can't restrict access to ${Path}: $($_.Exception.Message)" }
}
$Modify = '0x1301bf'  # logs and hub-pushed updates
$Read   = '0x1200a9'
Protect-Path $InstallDir $Modify

# Normalize hub URL: accept http(s):// or ws(s):// from the user; we
# need http(s):// for the bundle download and ws(s):// for the WS env.
$HttpUrl = $Url -replace '^ws:','http:' -replace '^wss:','https:'
$WsUrl   = $Url -replace '^http:','ws:'  -replace '^https:','wss:'
$HttpUrl = $HttpUrl.TrimEnd('/')
# Plain HTTP shows the code and the token to anyone on the path: it has to be
# asked for.
if (-not $AllowHttp -and $HttpUrl -notmatch '^(https://|http://(localhost|127\.0\.0\.1)([:/]|$))') {
  Die "$HttpUrl is not encrypted. Use the hub's https:// address (or its own HTTPS port with -Pin), or add -AllowHttp on a network you trust."
}
$WsUrl   = $WsUrl.TrimEnd('/')

# With -Pin, the hub is recognized by its public key instead of a certificate
# authority. PowerShell has no such option: curl.exe (Windows 10 1803+) does.
# -k only skips the CA check, the pin still applies.
$HubCert = ''
if ($Pin) {
  if ($Pin -notmatch '^[A-Za-z0-9+/]{43}=$') { Die "Invalid -Pin: copy the whole command from the hub UI." }
  if (-not $HttpUrl.StartsWith('https://')) { Die "-Pin needs an https:// hub URL." }
  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { Die "-Pin needs curl.exe (Windows 10 1803 or later)." }
  # Checked against the pin by curl; from now on the agent trusts only this.
  $HubCert = [string](& curl.exe -fsS -k --pinnedpubkey "sha256//$Pin" "$HttpUrl/agent-cert")
  if ($LASTEXITCODE -ne 0) { Die "Can't read the hub's certificate (curl exit $LASTEXITCODE; 90 = wrong key)." }
  if ($HubCert -notmatch '^[A-Za-z0-9+/]+=*$') { Die "Unexpected answer from $HttpUrl/agent-cert." }
}

Say "Downloading agent bundle from $HttpUrl/agent.mjs..."
if ($Pin) {
  & curl.exe -fsS -k --pinnedpubkey "sha256//$Pin" -o $BinPath "$HttpUrl/agent.mjs"
  if ($LASTEXITCODE -ne 0) { Die "Failed to download agent.mjs (curl exit $LASTEXITCODE; 90 = the hub's key does not match the pin)." }
} else {
  try {
    Invoke-WebRequest -Uri "$HttpUrl/agent.mjs" -OutFile $BinPath -UseBasicParsing -MaximumRedirection 0
  } catch {
    Die "Failed to download agent.mjs: $($_.Exception.Message)"
  }
}
Protect-Path $BinPath $Modify
Ok "Bundle saved to $BinPath"

# A one-time code (gpvc_...) from the hub UI is traded for the agent's own
# token. Done late, so a failed preflight doesn't use the code up.
if ($Secret.StartsWith('gpvc_')) {
  try {
    if ($Pin) {
      # In a file, so it isn't on the command line. Not piped: PowerShell 5.1
      # would add a CR, which makes the header invalid.
      $header = [IO.Path]::GetTempFileName()
      try {
        [IO.File]::WriteAllText($header, "Authorization: Bearer $HostId.$Secret")
        $Secret = [string](& curl.exe -fsS -k --pinnedpubkey "sha256//$Pin" -X POST -H "@$header" "$HttpUrl/api/agent-enroll")
      } finally { Remove-Item $header -Force }
      if ($LASTEXITCODE -ne 0) { throw "curl exit $LASTEXITCODE" }
    } else {
      $Secret = [string](Invoke-RestMethod -Method Post -Uri "$HttpUrl/api/agent-enroll" `
        -Headers @{ Authorization = "Bearer $HostId.$Secret" } -UseBasicParsing -MaximumRedirection 0)
    }
  } catch {
    Die "The hub refused the enrollment code ($($_.Exception.Message)). It works once and for 15 minutes: get a new one in Settings > Hosts > Rotate token."
  }
  if (-not $Secret.StartsWith('gpvr_')) { Die "Unexpected answer from $HttpUrl/api/agent-enroll." }
}

# ----------------------------------------------------------------------
# Env file: sourced by launcher.ps1 before invoking node. We use a
# .ps1 fragment instead of a .env because Scheduled Task actions don't
# support per-action environment variables on Win10 1809 the same way
# Linux systemd EnvironmentFile= does. The launcher approach is the
# portable equivalent.
# ----------------------------------------------------------------------
# A machine that refuses hub updates keeps refusing them after a re-run.
if ((Test-Path $EnvPath) -and (Select-String -Path $EnvPath -Pattern "AGENT_HUB_UPDATES\s*=\s*'0'" -Quiet)) {
  $NoHubUpdate = $true
}
$HubUpdates = if ($NoHubUpdate) { '0' } else { '1' }
@"
# Generated by install.ps1: do not edit. Re-run the installer to update.
`$env:HUB_URL     = '$WsUrl/agent'
`$env:HUB_CERT    = '$HubCert'
`$env:HOST_ID     = '$HostId'
`$env:AGENT_TOKEN = '$Secret'
`$env:TICK_MS     = '$TickMs'
`$env:FEATURES    = '$Features'
`$env:LOG_LEVEL   = 'info'
`$env:AGENT_HUB_UPDATES = '$HubUpdates'
"@ | Set-Content -Path $EnvPath -Encoding UTF8

# It contains the agent token.
Protect-Path $EnvPath $Read

# ----------------------------------------------------------------------
# Launcher: sources the env file then supervises node in a while-loop.
# The loop also handles hub-pushed agent updates: the agent writes the
# new bundle to agent.mjs.pending and exits; the launcher swaps it in
# before the next iteration. Without this loop a `process.exit(0)` from
# the agent (clean exit after update) would NOT trigger a Task Scheduler
# restart from an AtStartup trigger: the agent would stay dead until
# reboot. The loop makes the launcher itself the supervisor.
# ----------------------------------------------------------------------
$LogPath = Join-Path $InstallDir 'agent.log'

@"
# Generated by install.ps1: do not edit. Re-run the installer to update.
`$ErrorActionPreference = 'Continue'
`$bin     = '$BinPath'
`$pending = `"`$bin.pending`"
`$envFile = '$EnvPath'
`$node    = '$($node.Command.Path)'
`$logFile = '$LogPath'

# Rotate agent.log once it crosses 10 MB: shift .1/.2 -> .2/.3 (dropping
# the oldest .3), move the current file to .1, then let the next write
# recreate an empty agent.log. Without this the file grows unbounded:
# the agent's own stdout has no rotation of its own on Windows, unlike
# systemd's journal on Linux which caps itself automatically.
function Rotate-Log {
    if ((Test-Path `$logFile) -and ((Get-Item `$logFile).Length -ge 10MB)) {
        for (`$i = 3; `$i -ge 1; `$i--) {
            `$dst = "`$logFile.`$i"
            `$src = if (`$i -eq 1) { `$logFile } else { "`$logFile.`$(`$i - 1)" }
            if (Test-Path `$src) { Move-Item -Force `$src `$dst }
        }
    }
}

# Helper: timestamped append to the log file. The scheduled task runs
# hidden so there's no console to write to: without this
# log, a crashing node process is completely invisible. Operator can
# tail it via `Get-Content '$LogPath' -Wait`.
function Write-Log(`$msg) {
    Rotate-Log
    `$ts = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    Add-Content -Path `$logFile -Value "[`$ts] [launcher] `$msg"
}

Write-Log "supervisor started; node=`$node bin=`$bin"

while (`$true) {
    # Swap in any hub-pushed update before launching node. Move-Item
    # -Force overwrites the destination; the previous node process has
    # already exited by the time we reach this line so the file isn't
    # locked.
    if (Test-Path `$pending) {
        try {
            Move-Item -Force `$pending `$bin
            Write-Log "swapped pending bundle into `$bin"
        } catch {
            Write-Log "failed to swap pending bundle: `$(`$_.Exception.Message)"
        }
    }

    . `$envFile
    # Pipe node's combined stdout+stderr line-by-line so each line can
    # trigger a size-based rotation check first. `2>&1` merges the
    # streams BEFORE PowerShell's NativeCommandError handler sees
    # stderr: without that merge, every non-empty stderr line on a
    # non-zero exit triggers a "Au caractere launcher.ps1:NN" wrapper
    # error that pollutes the log. With the merge, node's own
    # formatted log lines are the only thing that lands in agent.log.
    & `$node `$bin 2>&1 | ForEach-Object {
        Rotate-Log
        Add-Content -Path `$logFile -Value `$_ -Encoding utf8
    }
    `$exitCode = `$LASTEXITCODE
    Write-Log "node exited with code `$exitCode; respawning in 5s"

    # Short backoff before respawning. Mirrors systemd's RestartSec=5
    # so the agent comes back within seconds of a clean update exit.
    # Longer for crash loops would be nicer but adds state; keep it
    # simple: operators can watch agent.log to spot crash loops.
    Start-Sleep -Seconds 5
}
"@ | Set-Content -Path $LauncherPs -Encoding UTF8
Protect-Path $LauncherPs $Read

# ----------------------------------------------------------------------
# Scheduled Task: run at boot, restart on failure, under a service account
# so it survives user logout.
# ----------------------------------------------------------------------
$action = New-ScheduledTaskAction `
  -Execute 'powershell.exe' `
  -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$LauncherPs`""

$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT15S'  # let the network come up before the WS dials

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 9999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

$principal = if ($AsSystem) {
  New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
} else {
  # Unrestricted adds the task's own SID ($TaskSid) to its processes.
  New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount -RunLevel Limited `
    -ProcessTokenSidType Unrestricted
}

# Stop + wait + unregister so the running launcher.ps1 + its child
# node.exe actually terminate before we re-create the task. Without
# the explicit Stop, Unregister leaves a leaked SYSTEM-owned
# powershell.exe + node.exe holding the OLD env/agent in memory.
# Symptom (observed v0.8.5 with rotated token): the new task starts
# a fresh node with the new token, but the leaked OLD node keeps
# trying to reconnect with the now-invalidated old token and spams
# `code=4001 Unauthorized` until the hub gives up on the host.
#
# Best-effort: Stop-ScheduledTask only signals; the child process
# may take a moment to exit. We also kill any node/powershell whose
# image lives in $InstallDir to cover the case where the task
# leaked its children before this rerun.
try {
  Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
} catch {}
try {
  Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.ExecutablePath -like "*$InstallDir*" -or $_.CommandLine -like "*$InstallDir*" } |
    ForEach-Object {
      try { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } catch {}
    }
} catch {}
Start-Sleep -Milliseconds 800
Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue

Register-ScheduledTask `
  -TaskName $TaskName `
  -Action $action `
  -Trigger $trigger `
  -Settings $settings `
  -Principal $principal `
  -Description "GpuViewR: pushes GPU metrics to $WsUrl/agent" | Out-Null

Ok "Scheduled task '$TaskName' registered."

# Start it now so the user doesn't have to reboot to validate.
$welcomed = { if (Test-Path $LogPath) { @(Select-String -Path $LogPath -Pattern 'Hub welcomed').Count } else { 0 } }
$before = & $welcomed
Start-ScheduledTask -TaskName $TaskName
Ok "Task started, waiting for the hub..."
$deadline = (Get-Date).AddSeconds(45)
while ((& $welcomed) -le $before -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
if ((& $welcomed) -gt $before) { Ok "Agent connected to the hub." }
else { Write-Host "! No connection yet. Check the agent log (command below)." -ForegroundColor Yellow }

Say ""
Say "Hub URL : $WsUrl/agent"
Say "Host ID : $HostId"
Say "Bundle  : $BinPath"
Say "Task    : $TaskName"
Say ""
Say "Verify the agent is talking to the hub on the /fleet view of $HttpUrl."
Say ""
Say "Tail the agent log (most useful for diagnosing connect failures):"
Say "  Get-Content '$LogPath' -Wait"
Say ""
Say "Task status + last exit code:"
Say "  Get-ScheduledTask -TaskName '$TaskName' | Get-ScheduledTaskInfo"
Say ""
Say "To uninstall later (paste in elevated PowerShell):"
Say "  iwr $HttpUrl/install.ps1 -OutFile `$env:TEMP\gpvr-uninstall.ps1 -UseBasicParsing"
Say "  & `$env:TEMP\gpvr-uninstall.ps1 -Uninstall"
