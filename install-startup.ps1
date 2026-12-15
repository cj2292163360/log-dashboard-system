$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $PSCommandPath
$vbs = Join-Path $dir 'start-hidden.vbs'
$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'Log-Dashboard.lnk'

if ($args -contains '-Remove') {
  Remove-Item $lnkPath -Force -ErrorAction SilentlyContinue
  Write-Host '[OK] startup shortcut removed'
  return
}

$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($lnkPath)
$lnk.TargetPath = (Get-Command wscript.exe).Source
$lnk.Arguments = '"' + $vbs + '"'
$lnk.WorkingDirectory = $dir
$lnk.WindowStyle = 7
$lnk.Description = 'log-dashboard-system (hidden launcher)'
Remove-Item (Join-Path $startup 'Log-Dashboard.lnk') -Force -ErrorAction SilentlyContinue
$lnk.Save()
Write-Host ('[OK] startup shortcut: ' + $lnkPath)
Write-Host ('     target: ' + $vbs)
