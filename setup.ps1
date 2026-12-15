# 日志看板：一键安装（开机免登录运行 + 防火墙 + 自检）
# 用法（普通窗口跑即可，脚本自己申请管理员）：
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1 -AsUser     # 用你的账户+密码启动（SYSTEM 失败时用）
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Remove     # 卸载
param([switch]$AsUser, [switch]$Remove, [switch]$Elevated)

$ErrorActionPreference = 'Stop'
$name = 'Log-Dashboard-Boot'
$dir = Split-Path -Parent $PSCommandPath
$port = 7801
$ruleName = 'Log Dashboard ' + $port

function Need-Admin {
  return ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

# ---------- 卸载 ----------
if ($Remove) {
  if (-not (Need-Admin)) {
    Start-Process powershell -Verb RunAs -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Remove -Elevated')
    return
  }
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Remove-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue
  Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'Log-Dashboard.lnk') -Force -ErrorAction SilentlyContinue
  Write-Host '[OK] 已卸载：开机任务、防火墙规则、登录启动项'
  return
}

# ---------- 申请管理员 ----------
if (-not (Need-Admin)) {
  Write-Host '需要管理员权限（防火墙规则 / 开机任务），正在申请...'
  $args2 = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Elevated'
  if ($AsUser) { $args2 += ' -AsUser' }
  Start-Process powershell -Verb RunAs -ArgumentList $args2
  return
}

Write-Host '=== 1. 环境检查 ==='
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { Write-Host '[X] 没找到 node，请先安装 Node.js' -ForegroundColor Red; exit 1 }
Write-Host ('  node      ' + $node)
$ssh = (Get-Command ssh -ErrorAction SilentlyContinue).Source
if (-not $ssh) { Write-Host '  [X] 没找到 ssh，请在“可选功能”里安装 OpenSSH 客户端' -ForegroundColor Red } else { Write-Host ('  ssh       ' + $ssh) }
$keyPath = Join-Path $env:USERPROFILE '.ssh'
if (Test-Path $keyPath) { Write-Host ('  ssh 密钥  ' + $keyPath) } else { Write-Host ('  [!] ' + $keyPath + ' 不存在，测试/预生产将无法连接') -ForegroundColor Yellow }

Write-Host '=== 2. 写配置 ==='
$cfgPath = Join-Path $dir 'config.local.json'
$cfg = @{}
if (Test-Path $cfgPath) { try { $o = Get-Content $cfgPath -Raw | ConvertFrom-Json; $o.PSObject.Properties | ForEach-Object { $cfg[$_.Name] = $_.Value } } catch {} }
$cfg['HOME_DIR'] = $env:USERPROFILE

# 私钥必须放在 SYSTEM 账户自己的 profile 下：
#   1) 项目目录带 Low 完整性标签，写进去的文件后续无法覆盖
#   2) SYSTEM 运行 ssh 时默认就找这个目录，不需要 -i
if ($AsUser) {
  # 用你的账户运行：直接用你自己的密钥，不复制
  $cfg["SSH_KEY"] = (Join-Path $env:USERPROFILE ".ssh\id_rsa")
  $cfg["SSH_KNOWN"] = (Join-Path $env:USERPROFILE ".ssh\known_hosts")
  Write-Host ("  key  " + $cfg["SSH_KEY"] + "（你的账户读取）")
} else {
  # SYSTEM 运行：密钥放 SYSTEM 自己的 profile（项目目录是 Low 完整性，写不了）
  $sysProfile = Join-Path $env:SystemRoot "System32\config\systemprofile"
  $sshDir = Join-Path $sysProfile ".ssh"
  if (-not (Test-Path $sshDir)) { New-Item -ItemType Directory -Force -Path $sshDir | Out-Null }
  $srcKey = Join-Path $env:USERPROFILE ".ssh\id_rsa"
  $srcKnown = Join-Path $env:USERPROFILE ".ssh\known_hosts"
  $dstKey = Join-Path $sshDir "id_rsa"
  $dstKnown = Join-Path $sshDir "known_hosts"
  if (Test-Path $srcKey) {
    Copy-Item $srcKey $dstKey -Force
    Copy-Item $srcKnown $dstKnown -Force -ErrorAction SilentlyContinue
    icacls $dstKey /inheritance:r /grant:r "SYSTEM:(R)" | Out-Null
    if (Test-Path $dstKnown) { icacls $dstKnown /inheritance:r /grant:r "SYSTEM:(R)" | Out-Null }
    $cfg["SSH_KEY"] = $dstKey
    $cfg["SSH_KNOWN"] = $dstKnown
    Write-Host ("  key  " + $dstKey + "（仅 SYSTEM 可读）")
  } else {
    Write-Host "  [!] 没找到 id_rsa，SSH 环境将不可用" -ForegroundColor Yellow
  }
}
[IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json), (New-Object System.Text.UTF8Encoding($false)))
Write-Host ('  ' + $cfgPath)
if (-not $cfg['LOG_ES_USER'] -or -not $cfg['LOG_ES_PASS']) { Write-Host '  [!] 未配置生产 ES 凭据，生产环境将不可用' -ForegroundColor Yellow }

# SSH-CLEANUP: 早期版本曾把密钥复制到项目目录，这里顺手清掉（管理员可删）
$oldSsh = Join-Path $dir '.ssh'
if (Test-Path $oldSsh) { Remove-Item $oldSsh -Recurse -Force -ErrorAction SilentlyContinue; Write-Host '  已清理项目目录下残留的 .ssh 副本' }

if ($cfg.ContainsKey('ENVS') -and $cfg['ENVS']) {
  Write-Host ('  使用 ENVS 数组配置，共 ' + @($cfg['ENVS']).Count + ' 个环境')
} else {
$need = 'LOG_SSH_TARGET','LOG_ROOT','LOG_PRE_JUMP','LOG_PRE_TARGET','LOG_PRE_ROOT','LOG_ES_KIBANA','LOG_ES_USER','LOG_ES_PASS'
$miss = @($need | Where-Object { -not $cfg[$_] })
if ($miss.Count -gt 0) {
  Write-Host ('  环境配置不完整，缺少: ' + ($miss -join ', ')) -ForegroundColor Yellow
  Write-Host ('  请编辑 ' + $cfgPath + '，或参考同目录 config.example.json') -ForegroundColor Yellow
} else { Write-Host '  环境配置完整' }
}

Write-Host '=== 3. 防火墙 ==='
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any | Out-Null
  Write-Host '  已添加入站规则（Profile=Any）'
} else { Write-Host '  规则已存在' }

Write-Host '=== 4. 注册开机任务 ==='
Remove-Item (Join-Path ([Environment]::GetFolderPath('Startup')) 'Log-Dashboard.lnk') -Force -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName 'Log-Dashboard' -Confirm:$false -ErrorAction SilentlyContinue
$action = New-ScheduledTaskAction -Execute $node -Argument ('"' + (Join-Path $dir 'supervise.mjs') + '"') -WorkingDirectory $dir
$trigger = New-ScheduledTaskTrigger -AtStartup
$trigger.Delay = 'PT30S'
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

if ($AsUser) {
  Write-Host '  使用你的账户运行，需要输入一次 Windows 密码（只存进本机任务配置）'
  $cred = Get-Credential -UserName "$env:USERDOMAIN\$env:USERNAME" -Message 'Windows 账户密码（Microsoft 账户请填邮箱+账户密码，不是 PIN）'
  try {
    Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -User $cred.UserName -Password $cred.GetNetworkCredential().Password -Description 'log-dashboard at boot' -Force | Out-Null
  } catch {
    Write-Host ('  [X] 注册失败：' + $_.Exception.Message) -ForegroundColor Red
    Write-Host ('      可先用登录后启动的方式：' + (Join-Path $dir 'start-hidden.vbs')) -ForegroundColor Yellow
    exit 1
  }
} else {
  $principal = New-ScheduledTaskPrincipal -UserId 'NT AUTHORITY\SYSTEM' -LogonType ServiceAccount -RunLevel Highest
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'log-dashboard at boot' -Force | Out-Null
}
Write-Host ('  已注册 ' + $name)

Write-Host '=== 5. 启动并自检 ==='
Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'supervise\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Get-Process wscript -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 2
Start-ScheduledTask -TaskName $name
Start-Sleep -Seconds 10
$ok = $false
for ($i = 0; $i -lt 10; $i++) {
  try { $r = Invoke-WebRequest ('http://127.0.0.1:' + $port + '/') -TimeoutSec 5 -UseBasicParsing; if ($r.StatusCode -eq 200) { $ok = $true; break } } catch {}
  Start-Sleep -Seconds 2
}
if (-not $ok) { Write-Host '[X] 服务没起来，请把上面的输出发给我' -ForegroundColor Red; exit 1 }
Write-Host ('  HTTP 200  http://127.0.0.1:' + $port + '/')

$sshOk = $false
try { $s = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/api/services?env=test') -TimeoutSec 40; if ($s.items.Count -gt 0) { $sshOk = $true; Write-Host ('  SSH 正常  测试环境 ' + $s.items.Count + ' 个服务') } else { Write-Host ('  [!] SSH 返回空: ' + $s.error) -ForegroundColor Yellow } } catch { Write-Host '  [!] SSH 调用失败' -ForegroundColor Yellow }
if (-not $sshOk -and -not $AsUser) {
  Write-Host ''
  Write-Host '  SYSTEM 身份读不到用户私钥，自动切换到你的账户运行' -ForegroundColor Yellow
  Write-Host '  需要输入一次 Windows 密码（只存进本机任务配置，不写任何文件）'
  $cred = Get-Credential -UserName "$env:USERDOMAIN\$env:USERNAME" -Message 'Windows 账户密码'
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -User $cred.UserName -Password $cred.GetNetworkCredential().Password -Description 'log-dashboard at boot' -Force | Out-Null
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'supervise\.mjs' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
  Start-ScheduledTask -TaskName $name
  Start-Sleep -Seconds 9
  try {
    $s2 = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/api/services?env=test') -TimeoutSec 40
    if ($s2.items.Count -gt 0) { $sshOk = $true; Write-Host ('  SSH 正常  测试环境 ' + $s2.items.Count + ' 个服务') -ForegroundColor Green }
    else { Write-Host ('  [!] 仍失败: ' + $s2.error) -ForegroundColor Red }
  } catch { Write-Host '  [!] 仍失败' -ForegroundColor Red }
}

Write-Host ''
$prodOk = $false
try {
  $p1 = Invoke-RestMethod ('http://127.0.0.1:' + $port + '/api/services?env=prod') -TimeoutSec 45
  if ($p1.items.Count -gt 0) { $prodOk = $true; Write-Host ('  生产 ES   正常（' + $p1.items.Count + ' 个服务）') -ForegroundColor Green }
  else { Write-Host ('  [!] 生产 ES: ' + $p1.error) -ForegroundColor Yellow }
} catch { Write-Host '  [!] 生产 ES 调用失败（代理要求用户身份认证时会出现）' -ForegroundColor Yellow }

Write-Host '=== 完成 ==='
Write-Host ('  本机   http://127.0.0.1:' + $port + '/')
foreach ($ip in (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }).IPAddress) {
  Write-Host ('  局域网 http://' + $ip + ':' + $port + '/')
}
Write-Host '  重启后无需登录，30 秒内自动启动'
