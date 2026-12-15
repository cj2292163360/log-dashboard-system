# 从「开机免登录」切回「登录后自启」（用你的账户跑，三个环境都通）
# 用法：powershell -ExecutionPolicy Bypass -File .\switch-to-login.ps1
param([switch]$Elevated)
$ErrorActionPreference = 'Continue'
$dir = Split-Path -Parent $PSCommandPath
$port = 7801

function Need-Admin { ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) }
if (-not (Need-Admin)) {
  Start-Process powershell -Verb RunAs -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Elevated')
  return
}

Write-Host '=== 1. 移除开机任务 ==='
Stop-ScheduledTask -TaskName 'Log-Dashboard-Boot' -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'Log-Dashboard-Boot' -Confirm:$false -ErrorAction SilentlyContinue
Write-Host '  已移除 Log-Dashboard-Boot'

Write-Host '=== 2. 停掉 SYSTEM 身份的服务实例 ==='
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'supervise\.mjs|log-dashboard-system.*server\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 2

Write-Host '=== 3. 装登录启动项 ==='
& (Join-Path $dir 'install-startup.ps1')

Write-Host '=== 4. 现在就用你的账户启动 ==='
Start-Process -FilePath wscript.exe -ArgumentList ('"' + (Join-Path $dir 'start-hidden.vbs') + '"')
Start-Sleep -Seconds 8
for ($i = 0; $i -lt 10; $i++) {
  try { $r = Invoke-WebRequest ('http://127.0.0.1:' + $port + '/') -TimeoutSec 4 -UseBasicParsing; if ($r.StatusCode -eq 200) { break } } catch {}
  Start-Sleep -Seconds 2
}
try { Write-Host ('  HTTP ' + (Invoke-WebRequest ('http://127.0.0.1:' + $port + '/') -TimeoutSec 5 -UseBasicParsing).StatusCode) } catch { Write-Host '  [!] 服务未起来' }

Write-Host '=== 5. 三环境自检 ==='
try { $s = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/api/services?env=test') -TimeoutSec 40; Write-Host ('  测试   ' + $s.items.Count + ' 个服务') } catch { Write-Host '  测试   [!] 失败' }
try { $s = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/api/services?env=pre') -TimeoutSec 40; Write-Host ('  预生产 ' + $s.items.Count + ' 个目录/文件') } catch { Write-Host '  预生产 [!] 失败' }
try {
  $p = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/api/services?env=prod') -TimeoutSec 45
  Write-Host ('  生产   ' + $p.items.Count + ' 个服务')
} catch { Write-Host '  生产   [!] 失败' }

Write-Host ''
Write-Host '完成。如果要开机后完全不用手动操作，再执行一次：'
Write-Host '  control userpasswords2  → 取消勾选「必须输入用户名和密码」→ 输入微软账户密码'
