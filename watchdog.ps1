# XiaoYu-BreakArmor · 看门狗（计划任务每 3 分钟跑一次，无窗口）
# 只做两件事：代理掉线就拉起；宿主文件被换过就交给 ensure 自愈。
# 有输出才写日志（正常一轮什么都不打印），日志超过 1MB 轮转。
$ErrorActionPreference = 'SilentlyContinue'
$Kit = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$Cli = Join-Path $Kit 'bin\agarmor.mjs'

. (Join-Path $Kit 'scripts\agarmor-node.ps1')
$node = Resolve-AgarmorNode -Kit $Kit
if (-not $node -or -not (Test-Path $Cli)) { exit 0 }

$log = Join-Path $Kit 'logs\watchdog-console.log'
try {
  if ((Get-Item $log).Length -gt 1MB) {
    Remove-Item ($log + '.1') -Force
    Move-Item $log ($log + '.1') -Force
  }
} catch {}

$out = & $node $Cli watchdog 2>&1 | Out-String
if ($out.Trim()) {
  New-Item -ItemType Directory -Force (Split-Path $log) | Out-Null
  "$(Get-Date -Format s) $($out.Trim())" | Add-Content -Path $log
}
