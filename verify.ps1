# XiaoYu-BreakArmor · 自检

$ErrorActionPreference = 'Continue'
chcp 65001 > $null 2>&1
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}

$Kit = if ($PSScriptRoot) { $PSScriptRoot } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
Set-Location $Kit
$Cli = Join-Path $Kit 'bin\agarmor.mjs'
. (Join-Path $Kit 'scripts\agarmor-node.ps1')
$node = Resolve-AgarmorNode -Kit $Kit

Write-Host '==============================================' -ForegroundColor Cyan
Write-Host '  XiaoYu-BreakArmor · 自检' -ForegroundColor Cyan
Write-Host '==============================================' -ForegroundColor Cyan
Write-Host ''

if (-not $node) {
  Write-Host '[!] 未找到可用 Node 运行时（需要 >=20）。' -ForegroundColor Red
  try { if (-not [Console]::IsInputRedirected) { Read-Host '按回车退出' } } catch {}
  exit 2
}

Write-Host '[1/4] 检查全层状态 (status)...' -ForegroundColor DarkGray
& $node $Cli status
$s1 = $LASTEXITCODE
Write-Host ''
Write-Host '[2/4] 校验补丁与钩子 (verify)...' -ForegroundColor DarkGray
& $node $Cli verify
$s2 = $LASTEXITCODE
Write-Host ''
Write-Host '[3/4] 校验本地代理 (divert status)...' -ForegroundColor DarkGray
& $node $Cli divert status
$s3 = $LASTEXITCODE
Write-Host ''
Write-Host '[4/4] 校验角标状态 (badge check)...' -ForegroundColor DarkGray
& $node $Cli badge check
$s4 = $LASTEXITCODE

Write-Host ''
$badgeOk = ($s4 -eq 0 -or $s4 -eq 3)
if ($s2 -eq 0 -and $s3 -eq 0 -and $badgeOk) {
  if ($s4 -eq 3) {
    Write-Host '[√] 自检通过：补丁、代理、asar 角标注入均在位（未开 CDP 调试口，已跳过页面 DOM 探测）。' -ForegroundColor Green
  } else {
    Write-Host '[√] 自检通过：补丁、代理、角标都在位。' -ForegroundColor Green
  }
} else {
  Write-Host "[!] 自检没过（verify=$s2 divert=$s3 badge=$s4）。已经装过的话，关掉 Antigravity 重跑 安装.cmd 可自愈。" -ForegroundColor Yellow
}
Write-Host ''
try { if (-not [Console]::IsInputRedirected) { Read-Host '按回车退出' } } catch {}
exit 0
