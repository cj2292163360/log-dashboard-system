Set-Location $PSScriptRoot

$port = 7801
$ruleName = 'Log Dashboard ' + $port

$env:BIND = '0.0.0.0'
$env:PORT = '' + $port

# --- firewall: allow inbound on ALL profiles ---
$hasRule = $null
try { $hasRule = Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue } catch {}
if ($hasRule -and "$($hasRule.Profile)" -ne 'Any') {
  try { Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction Stop; $hasRule = $null } catch {}
}
if (-not $hasRule) {
  $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  if ($isAdmin) {
    try {
      New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any -ErrorAction Stop | Out-Null
      Write-Host '[OK] firewall rule added (Profile=Any)' -ForegroundColor Green
    } catch {
      Write-Host ('[FAIL] ' + $_.Exception.Message) -ForegroundColor Red
    }
  } else {
    Write-Host '[WARN] not admin, firewall rule NOT added. Run PowerShell as Administrator:' -ForegroundColor Yellow
    Write-Host ('  New-NetFirewallRule -DisplayName "' + $ruleName + '" -Direction Inbound -Protocol TCP -LocalPort ' + $port + ' -Action Allow -Profile Any') -ForegroundColor Yellow
  }
} else {
  Write-Host '[OK] firewall rule already present (Profile=Any)' -ForegroundColor Green
}

$ips = @()
try {
  $ips = @((Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop |
    Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }).IPAddress)
} catch {}
if ($ips.Count -eq 0) {
  $ips = @(ipconfig | ForEach-Object { if ($_ -match 'IPv4.*?:\s*(\d+\.\d+\.\d+\.\d+)') { $Matches[1] } })
}
if ($ips.Count -eq 0) { $ips = @(hostname) }
Write-Host ''
Write-Host ('  local   http://127.0.0.1:' + $port + '/')
foreach ($ip in $ips) { Write-Host ('  LAN     http://' + $ip + ':' + $port + '/') }
Write-Host '  close this window to stop the service'
Write-Host ''

node server.mjs
