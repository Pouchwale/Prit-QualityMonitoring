# Restarts the "Quality Server" Windows service (scripts\install-service.ps1 set it up) and waits
# until the server answers again. Double-click "Restart Quality Server.bat" to run it.

$ErrorActionPreference = 'Continue'
$service = 'qualityserver.exe'
$checks = @('http://127.0.0.1:4000/api/health', 'http://127.0.0.1:4011/health', 'http://127.0.0.1:4012/health', 'http://127.0.0.1:4013/api/health')

function Test-ServerUp {
  foreach ($url in $checks) {
    try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 4 -Uri $url).StatusCode -ne 200) { return $false } } catch { return $false }
  }
  return $true
}

if (-not (Get-Service -Name $service -ErrorAction SilentlyContinue)) {
  Write-Host 'The Quality Server service is not installed. Run scripts\install-service.ps1 first.'
  Read-Host 'Press Enter to close'
  exit 1
}

Write-Host '1/2 Restarting the Quality Server service...'
Restart-Service -Name $service -Force

Write-Host '2/2 Waiting for the server (up to 3 minutes)...'
$up = $false
for ($i = 0; $i -lt 36; $i++) {
  Start-Sleep -Seconds 5
  if (Test-ServerUp) { $up = $true; break }
}

if ($up) { Write-Host 'Server is up. Done.' } else { Write-Host 'Server did not come up in time. See backend\service\daemon\ for the log.' }
Write-Host ''
Read-Host 'Press Enter to close'
