# One-time switch to the "Quality Server" Windows service (node-windows). Asks Windows for admin
# rights, then: removes the old watchdog task, stops the server.bat window, installs and starts the
# service, and lets the Windows user "admin" start / stop / restart it without admin rights (for
# "Restart Quality Server.bat"). Writes logs\service-install.log.
param([switch]$Elevated, [string]$UserSid)

$root = 'C:\Users\admin\Documents\Quality project'
$log = Join-Path $root 'logs\service-install.log'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  # The user who asked, before elevation (its SID is given the right to control the service).
  $sid = ([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value
  Start-Process powershell.exe -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -Elevated -UserSid $sid"
  exit 0
}
$userSid = $UserSid

New-Item -ItemType Directory -Force -Path (Split-Path $log) | Out-Null
Start-Transcript -Path $log -Force | Out-Null
try {
  Write-Host '1/5 Removing the old watchdog task'
  Stop-ScheduledTask -TaskName 'Quality Server Watchdog' -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName 'Quality Server Watchdog' -Confirm:$false -ErrorAction SilentlyContinue

  Write-Host '2/5 Stopping the server.bat window'
  $listener = Get-NetTCPConnection -LocalPort 4000 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($listener) {
    $id = $listener.OwningProcess
    for ($i = 0; $i -lt 8; $i++) {
      $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"
      if (-not $p) { break }
      if ($p.Name -eq 'cmd.exe' -and $p.CommandLine -like '*server.bat*') { taskkill /PID $id /T /F | Out-Null; break }
      $id = $p.ParentProcessId
    }
  }
  Start-Sleep -Seconds 5

  Write-Host '3/5 Installing the Quality Server service'
  Push-Location (Join-Path $root 'backend')
  & node service\install-service.mjs
  Pop-Location
  for ($i = 0; $i -lt 30 -and -not (Get-Service -Name 'qualityserver.exe' -ErrorAction SilentlyContinue); $i++) { Start-Sleep -Seconds 2 }
  $svc = Get-Service -Name 'qualityserver.exe' -ErrorAction SilentlyContinue
  if (-not $svc) { throw 'The service was not created.' }
  Set-Service -Name 'qualityserver.exe' -StartupType Automatic

  Write-Host '4/5 Letting the Windows user control the service'
  if ($userSid) {
    $sd = (sc.exe sdshow qualityserver.exe | Where-Object { $_ -match 'D:' }) -join ''
    $ace = "(A;;RPWPDTLOCRRC;;;$userSid)"
    if ($sd -and $sd -notlike "*$userSid*") {
      $new = if ($sd -match 'S:') { $sd -replace 'S:', "${ace}S:" } else { "$sd$ace" }
      sc.exe sdset qualityserver.exe $new | Out-Host
    }
  }

  Write-Host '5/5 Waiting for the server'
  $up = $false
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 5
    try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 http://127.0.0.1:4000/api/health).StatusCode -eq 200) { $up = $true; break } } catch {}
  }
  Write-Host ("RESULT: service {0}, server {1}" -f (Get-Service 'qualityserver.exe').Status, $(if ($up) { 'UP' } else { 'NOT UP' }))
} catch {
  Write-Host "RESULT: FAILED - $_"
} finally {
  Stop-Transcript | Out-Null
}
