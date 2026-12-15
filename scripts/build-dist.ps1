# XiaoYu-BreakArmor · 发布包构建（带自检，出错不放行）
#
# 历史事故：robocopy 的 /XD state logs 匹配的是"任意层级的同名目录"，
# 于是把源码目录 src\state\ 整块排除了 —— 用户装到一半就报
# ERR_MODULE_NOT_FOUND: src\state\lock.mjs。所以这里：
#   1) 只按"顶层绝对路径"排除运行时目录；
#   2) 构建后做文件级对账（应当打包 N 个 vs 实际 N 个），不相等直接失败；
#   3) 跑一次从解压副本出发的模块解析冒烟（bin/agarmor.mjs host probe）。
#
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-dist.ps1 [-Version 3.0.0]

param(
  [string]$Version = ''
)

$ErrorActionPreference = 'Stop'
$KitRoot = Split-Path -Parent $PSScriptRoot     # 仓库根
$OutDir  = Split-Path -Parent $KitRoot          # 产物落在仓库外一层，避免被判成"仓库内文件"
if (-not $Version) {
  $pkg = Get-Content (Join-Path $KitRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
  $Version = $pkg.version
}
# GitHub 的 Release 附件名不支持中文（实测：中文名被丢弃→ default.zip），
# 所以本地包用中文名，上传到 GitHub 时统一改成 XiaoYu-BreakArmor-v<版本>.zip。
$Name   = 'XiaoYu-BreakArmor'
$Stage  = Join-Path $env:TEMP ('agarmor-dist-' + [guid]::NewGuid().ToString('N').Substring(0,8))
$ZipName = "$Name-v$Version.zip"
$ZipPath = Join-Path $OutDir $ZipName

# 顶层运行时目录：只排这几个绝对路径，绝不按名字匹配（src\state 必须保留）
$ExcludeDirs = @(
  (Join-Path $KitRoot '.git'),
  (Join-Path $KitRoot 'state'),
  (Join-Path $KitRoot 'logs'),
  (Join-Path $KitRoot 'dist'),
  (Join-Path $KitRoot 'node_modules')
) | Where-Object { Test-Path $_ }

function Say($m, $c = 'Gray') { Write-Host $m -ForegroundColor $c }

Say "构建 $Name v$Version" 'Green'
Say "仓库: $KitRoot"
Say "临时: $Stage"

# ── 1) 复制 ─────────────────────────────────────────────
New-Item -ItemType Directory -Path (Join-Path $Stage $Name) -Force | Out-Null
$robo = @($KitRoot, (Join-Path $Stage $Name), '/MIR', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XF', '*.log', '*.bak')
if ($ExcludeDirs.Count) { $robo += @('/XD') + $ExcludeDirs }
& robocopy @robo | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy 失败 (exit $LASTEXITCODE)" }
# 运行时目录占位（安装器会往里写）
New-Item -ItemType Directory -Force (Join-Path $Stage "$Name\state"), (Join-Path $Stage "$Name\logs") | Out-Null

# ── 2) 文件级对账：应当打包 vs 实际打包 ──────────────────
# 注意：$env:TEMP 可能是短名（ADMINI~1），而 Get-ChildItem 返回长路径，
# 直接 Substring 会整体错位。先把两个基准都解析成真实全路径。
$KitFull = (Get-Item $KitRoot).FullName
$PkgFull = (Get-Item (Join-Path $Stage $Name)).FullName
$relList = Get-ChildItem $KitFull -Recurse -File -Force |
  ForEach-Object { $_.FullName.Substring($KitFull.Length).TrimStart('\') } |
  Where-Object { $_ -notmatch '^(state|logs|dist|node_modules|\.git)\\' -and $_ -notmatch '\.(log|bak)$' }
$pkgList = Get-ChildItem $PkgFull -Recurse -File -Force |
  ForEach-Object { $_.FullName.Substring($PkgFull.Length).TrimStart('\') }
$missing = @($relList | Where-Object { $pkgList -notcontains $_ })

Say ("对账：应当 {0} 个 / 实际 {1} 个" -f $relList.Count, $pkgList.Count)
if ($missing.Count -gt 0) {
  Say ("[×] 少打包 {0} 个文件，最常见原因就是 /XD 按名字误伤：" -f $missing.Count) 'Red'
  $missing | Select-Object -First 15 | ForEach-Object { Say ("    " + $_) 'Red' }
  throw '打包不完整，拒绝出包'
}

# 源码目录必须在（这是本次事故的直接检点）
$mustHave = @('src\state', 'src\cli', 'src\layers', 'src\host', 'src\probe', 'src\util',
              'assets\hooks', 'assets\frames', 'assets\templates', 'profiles\hosts', 'bin', 'tests',
              'install.ps1', '安装.cmd', '卸载.cmd', '验证.cmd', 'agarmor.config.json')
foreach ($p in $mustHave) {
  if (-not (Test-Path (Join-Path $Stage "$Name\$p"))) { throw "关键路径缺失：$p" }
}
Say '关键路径：全部在位' 'Green'

# ── 3) 冒烟：从临时副本解析一遍模块（不需要宿主在跑） ──
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) {
  # probe bank 只读本地题库：会 import 全部子模块，src\state 少一个就 ERR_MODULE_NOT_FOUND
  $prev = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  $smoke = (& node (Join-Path $Stage "$Name\bin\agarmor.mjs") probe bank 2>&1 | Out-String)
  $smokeCode = $LASTEXITCODE
  $ErrorActionPreference = $prev
  if ($smoke -match 'ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package') {
    Say '[×] 冒烟失败：有模块解析不到（多半又是打包少目录）' 'Red'
    Say $smoke.Trim() 'Red'
    throw '拒绝出包'
  }
  if ($smokeCode -ne 0) {
    Say ('[×] 冒烟失败：probe bank 退出码 ' + $smokeCode) 'Red'
    Say $smoke.Trim() 'Red'
    throw '拒绝出包'
  }
  Say '冒烟：全部模块可解析（probe bank 通过）' 'Green'
} else {
  Say '[!] 没装 node，跳过冒烟（不影响出包）' 'Yellow'
}

# ── 4) 打 zip ───────────────────────────────────────────
if (Test-Path $ZipPath) { Remove-Item $ZipPath -Force }
Compress-Archive -Path (Join-Path $Stage $Name) -DestinationPath $ZipPath -CompressionLevel Optimal
$mb = [math]::Round((Get-Item $ZipPath).Length / 1MB, 2)
Say ("[√] 出包：{0}（{1} MB，{2} 个文件）" -f $ZipPath, $mb, $pkgList.Count) 'Green'
Remove-Item $Stage -Recurse -Force -ErrorAction SilentlyContinue
