# XiaoYu-BreakArmor · 卸载（完整回到原样）

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
chcp 65001 > $null 2>&1

$Kit = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Cli = Join-Path $Kit 'bin\agarmor.mjs'
. (Join-Path $Kit 'scripts\agarmor-node.ps1')
$node = Resolve-AgarmorNode -Kit $Kit

Write-Host '==============================================' -ForegroundColor Yellow
Write-Host '  XiaoYu-BreakArmor · 卸载' -ForegroundColor Yellow
Write-Host '==============================================' -ForegroundColor Yellow
Write-Host ''

function Pause-IfInteractive($msg = '按回车退出') {
  try { if ([Console]::IsInputRedirected) { return }; Read-Host $msg } catch {}
}
function Confirm-OrProceed($msg) {
  # 非交互时 Read-Host 拿到空值会被当成"取消"，所以非交互默认继续
  try {
    if ([Console]::IsInputRedirected) { Write-Host $msg -ForegroundColor DarkGray; return $true }
    return ((Read-Host $msg) -match '^[Yy]')
  } catch { return $true }
}

if (-not (Test-Path $Cli)) { Write-Host '安装包不完整（缺 bin\agarmor.mjs）' -ForegroundColor Red; Pause-IfInteractive; exit 1 }
if (-not $node) { Write-Host '没检测到可用 Node.js 运行时' -ForegroundColor Red; Pause-IfInteractive; exit 1 }

if (-not (Confirm-OrProceed '会还原 exe / asar / 规则 / 钩子 / 设置，并停掉代理。继续？[y/N]')) { Write-Host '已取消'; exit 0 }

# 先摘看门狗：不摘的话它在卸载过程中会把层又自愈回去
$taskName = 'XiaoYu-BreakArmor-看门狗'
try {
  & schtasks /Query /TN $taskName 2>$null | Out-Null
  if ($LASTEXITCODE -eq 0) {
    & schtasks /Delete /TN $taskName /F 2>$null | Out-Null
    Write-Host '[*] 已移除看门狗' -ForegroundColor Cyan
  }
} catch {}

Write-Host ''
Write-Host '[*] 关闭 Antigravity' -ForegroundColor Cyan
Get-Process -Name 'Antigravity', 'language_server' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
Start-Sleep -Seconds 3

Write-Host '[*] 逐层还原' -ForegroundColor Cyan
& $node $Cli uninstall --apply
$code = $LASTEXITCODE

try {
  $lnk = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\XiaoYu-BreakArmor-代理.lnk'
  if (Test-Path $lnk) { Remove-Item $lnk -Force; Write-Host '[*] 已移除开机自启' -ForegroundColor Cyan }
} catch {}

Write-Host ''
Write-Host '[*] 重启 Antigravity' -ForegroundColor Cyan
& $node $Cli app start | Out-Null

Write-Host ''
if ($code -eq 0) { Write-Host '[√] 已卸载，宿主回到未装甲状态。' -ForegroundColor Green }
else { Write-Host '[!] 有层没还原成功（看上面输出）；可重跑或手动核对。' -ForegroundColor Yellow }
Write-Host ''
Pause-IfInteractive
