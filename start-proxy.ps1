# XiaoYu-BreakArmor · 静默确保代理在跑（开机自启用，无窗口）
# -Visible is used by 修正代理.cmd and prints the result for interactive runs.
param([switch]$Visible)
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'
$Kit = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Cli = Join-Path $Kit 'bin\agarmor.mjs'
. (Join-Path $Kit 'scripts\agarmor-node.ps1')
$node = Resolve-AgarmorNode -Kit $Kit
if (-not $node -or -not (Test-Path $Cli)) {
    if ($Visible) { Write-Host '[!] 未找到可用的 Node 运行时或 bin\agarmor.mjs。' -ForegroundColor Red }
    exit 1
}

$port = 50100
try {
    $cfg = Get-Content (Join-Path $Kit 'agarmor.config.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($cfg.divert.port) { $port = [int]$cfg.divert.port }
} catch {}

function Test-AgarmorProxy {
    try {
        $r = Invoke-WebRequest -UseBasicParsing -Uri "http://127.0.0.1:$port/__agarmor_alive" -TimeoutSec 3
        return ($r.StatusCode -eq 200 -and $r.Content -match 'ok')
    } catch { return $false }
}

if (Test-AgarmorProxy) {
    if ($Visible) { Write-Host "[OK] 代理已在运行：http://127.0.0.1:$port" -ForegroundColor Green }
    exit 0
}

$log = Join-Path $Kit 'logs\autostart.log'
New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
"$(Get-Date -Format s) 代理未在跑，使用 $node 重新拉起" | Add-Content $log
if ($Visible) { Write-Host "[*] Node: $node" -ForegroundColor DarkGray; Write-Host '[*] 正在启动改道代理...' -ForegroundColor Cyan }
& $node $Cli divert start *>> $log
# The libuv clock assertion can terminate the short-lived CLI after it has
# already spawned the detached proxy, so trust the HTTP probe, not exit code.
for ($i = 0; $i -lt 20; $i++) {
    if (Test-AgarmorProxy) {
        if ($Visible) { Write-Host "[OK] 代理已启动：http://127.0.0.1:$port" -ForegroundColor Green }
        exit 0
    }
    Start-Sleep -Milliseconds 250
}
"$(Get-Date -Format s) 代理启动失败，详见 logs\divert.log / logs\autostart.log" | Add-Content $log
if ($Visible) { Write-Host '[!] 代理启动失败，详见 logs\autostart.log 与 logs\divert.log' -ForegroundColor Red }
exit 1
