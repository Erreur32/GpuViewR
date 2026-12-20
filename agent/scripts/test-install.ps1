# End-to-end test of install.ps1 on a disposable Windows machine (CI runner):
# starts a hub from the sources, installs the agent from it, checks the
# account and permissions, re-installs over HTTPS with -Pin, uninstalls.
# Run from the repository root, elevated, after `npm run build:agent`.

$ErrorActionPreference = 'Stop'
$dir  = "$env:ProgramData\GpuViewR-Agent"
$log  = "$dir\agent.log"
$work = Join-Path ([IO.Path]::GetTempPath()) "gpvr-test-$PID"
New-Item -ItemType Directory $work | Out-Null

function Check([string]$name, [bool]$ok) {
  if (-not $ok) { throw "FAIL $name" }
  Write-Host "ok   $name"
}

# Runs a script block under the agent's account, with the agent's task SID
# or not, and returns what it wrote.
function Invoke-AsService([string]$code, [string]$task) {
  $out = "$env:PUBLIC\gpvr-probe.txt"; Remove-Item $out -ErrorAction SilentlyContinue
  $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("& { $code } *>&1 | Out-File '$out' -Encoding utf8; 'END' | Out-File '$out' -Append -Encoding utf8"))
  $action = New-ScheduledTaskAction -Execute powershell.exe -Argument "-NoProfile -EncodedCommand $encoded"
  $who = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount -ProcessTokenSidType Unrestricted
  New-Item $out -ItemType File -Force | Out-Null
  & icacls.exe $out /grant '*S-1-5-19:(M)' | Out-Null
  Register-ScheduledTask -TaskName $task -Action $action -Principal $who -Force | Out-Null
  Start-ScheduledTask -TaskName $task
  for ($i = 0; $i -lt 240 -and -not (Select-String $out -Pattern '^END' -Quiet); $i++) { Start-Sleep -Milliseconds 250 }
  Unregister-ScheduledTask -TaskName $task -Confirm:$false
  Get-Content $out -Raw
}

function Install([string[]]$options) {
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\install.ps1" @options | Out-Host
  return $LASTEXITCODE -eq 0
}
function Get-Agent { (Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -like '*agent.mjs*') }
function Get-AgentSid { (Invoke-CimMethod @(Get-Agent)[0] -MethodName GetOwnerSid).Sid }

$env:DATA_DIR = $work; $env:PORT = '3915'; $env:AGENT_TLS_PORT = '3916'; $env:AGENT_TLS_LISTEN_PORT = '3916'
$env:NODE_ENV = 'development'; $env:JWT_SECRET = [guid]::NewGuid().ToString() + [guid]::NewGuid()
$hub = Start-Process node -ArgumentList '--import', 'tsx', 'server/index.ts' -PassThru -NoNewWindow `
  -RedirectStandardOutput "$work\hub.log" -RedirectStandardError "$work\hub.err"
try {
  $base = 'http://127.0.0.1:3915'
  for ($i = 0; ; $i++) {
    try { Invoke-RestMethod "$base/api/health" | Out-Null; break }
    catch { if ($i -ge 120 -or $hub.HasExited) { throw 'the hub did not start' }; Start-Sleep -Milliseconds 500 }
  }
  $random = [guid]::NewGuid().ToString().ToUpper() + [guid]::NewGuid()
  $json = @{ ContentType = 'application/json'; Method = 'Post' }
  # The session is a cookie, kept in $session.
  Invoke-RestMethod "$base/api/auth/register" @json -SessionVariable session -Body (@{ username = 'admin'; password = $random } | ConvertTo-Json) | Out-Null
  $code = (Invoke-RestMethod "$base/api/hosts" @json -WebSession $session -Body '{"label":"win"}').code

  Invoke-WebRequest "$base/install.ps1" -OutFile "$work\install.ps1" -UseBasicParsing
  $refused = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$work\install.ps1" -Url 'http://hub.example.com:7510' -Token $code | Out-String
  Check 'plain http is refused without -AllowHttp' ($LASTEXITCODE -ne 0 -and $refused -match 'is not encrypted')
  Check 'the installer succeeds' (Install '-Url', $base, '-Token', $code)
  Check 'the agent is connected' ([bool](Select-String $log -Pattern 'Hub welcomed' -Quiet))

  Check 'one agent process' (@(Get-Agent).Count -eq 1)
  Check 'it runs as LOCAL SERVICE' ((Get-AgentSid) -eq 'S-1-5-19')

  # Same account, other task: no access to the token, nor to the folder.
  $other = Invoke-AsService "Get-Content '$dir\agent.env.ps1'; 'x' > '$dir\evil.txt'" 'gpvr-other'
  Check 'another LOCAL SERVICE program cannot read the token' ($other -match 'END' -and $other -notmatch 'AGENT_TOKEN')
  Check 'nor write in the folder' (-not (Test-Path "$dir\evil.txt"))
  foreach ($f in $dir, "$dir\agent.env.ps1", "$dir\launcher.ps1", "$dir\agent.mjs") {
    $sddl = (Get-Acl $f).Sddl
    Check "only SYSTEM, Administrators and the task on $(Split-Path $f -Leaf)" `
      ($sddl -match '^O:BA' -and @([regex]::Matches($sddl, '\(A;[^)]*;([^;)]+)\)') | Where-Object { $_.Groups[1].Value -notmatch '^(SY|BA|S-1-5-87-.*)$' }).Count -eq 0)
  }

  $rows = Invoke-AsService '"rows=" + @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine).Count' 'gpvr-probe'
  Check 'that account can read the GPU counters' ($rows -match 'rows=[1-9]')

  # How processes are tied to an NVIDIA card: the adapter ids of the counters
  # must be the ones in the registry.
  $ids = Invoke-AsService @'
Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | ForEach-Object { if ($_.Name -match 'luid_(0x\w+?_0x\w+?)_phys') { 'counter ' + $matches[1] } } | Sort-Object -Unique
Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\DirectX' | Get-ItemProperty | Where-Object { $null -ne $_.AdapterLuid } | ForEach-Object { $h = ([int64]$_.AdapterLuid).ToString('X16'); 'registry 0x' + $h.Substring(0, 8) + '_0x' + $h.Substring(8) + ' vendor=' + $_.VendorId + ' ' + $_.Description }
'@ 'gpvr-adapters'
  Write-Host $ids
  $known = [regex]::Matches($ids, 'registry (\S+)') | ForEach-Object { $_.Groups[1].Value }
  Check 'the counters and the registry name the same adapters' `
    (@([regex]::Matches($ids, 'counter (\S+)') | Where-Object { $known -contains $_.Groups[1].Value }).Count -gt 0)

  # Hub-pushed update: the launcher swaps the staged bundle in.
  $hash = (Get-FileHash "$dir\agent.mjs").Hash
  Copy-Item "$dir\agent.mjs" "$dir\agent.mjs.pending"; Add-Content "$dir\agent.mjs.pending" '// staged'
  Stop-Process -Id @(Get-Agent)[0].ProcessId -Force
  for ($i = 0; $i -lt 80 -and (Test-Path "$dir\agent.mjs.pending"); $i++) { Start-Sleep -Milliseconds 250 }
  Check 'a staged update is installed' ((Get-FileHash "$dir\agent.mjs").Hash -ne $hash)

  # HTTPS with the hub's pinned key, over the existing install.
  $hosts = Invoke-RestMethod "$base/api/hosts" -WebSession $session
  $pin = $hosts.agent_tls.pin; $id = $code.Split('.')[0]
  $code = (Invoke-RestMethod "$base/api/hosts/$id/rotate-token" -Method Post -WebSession $session).code
  $tls = '-Url', 'https://127.0.0.1:3916', '-Token', $code
  Check 'a wrong pin is refused' (-not (Install ($tls + '-Pin', ('A' * 43 + '='))))
  Check 'the pinned install succeeds' (Install ($tls + '-Pin', $pin))
  Check 'the agent is connected over wss' ([bool](Select-String $log -Pattern 'Connecting to wss:' -Quiet) -and
    (Invoke-RestMethod "$base/api/health").hostsOnline -eq 1)

  $code = (Invoke-RestMethod "$base/api/hosts/$id/rotate-token" -Method Post -WebSession $session).code
  Check 'install with -AsSystem' (Install '-Url', $base, '-Token', $code, '-AsSystem')
  Check 'it runs as SYSTEM' ((Get-AgentSid) -eq 'S-1-5-18')

  Install '-Uninstall' | Out-Null
  Check 'uninstall removes the folder and the task' (-not (Test-Path $dir) -and -not (Get-ScheduledTask 'GpuViewR Agent' -ErrorAction SilentlyContinue))
} catch {
  Write-Host "--- agent.log"; Get-Content $log -Tail 60 -ErrorAction SilentlyContinue
  Write-Host "--- hub.log"; Get-Content "$work\hub.log", "$work\hub.err" -Tail 40 -ErrorAction SilentlyContinue
  throw
} finally {
  Stop-Process -Id $hub.Id -Force -ErrorAction SilentlyContinue
}
