# Pick a stable Node runtime for the launcher scripts.
# Node 26.13.1 (and sometimes 24.x on this clock) can hit the libuv Windows
# assertion "new_time >= loop->time" after a system-time adjustment. Prefer an
# explicit override or the bundled Node 24 runtime; keep PATH node as fallback.
function Resolve-AgarmorNode {
    param([string]$Kit = '')
    if (-not $Kit) {
        $Kit = Split-Path -Parent $PSScriptRoot
    }
    $candidates = @()
    if ($env:AGARMOR_NODE) { $candidates += $env:AGARMOR_NODE }
    $candidates += (Join-Path $Kit 'runtime\node.exe')
    $candidates += (Join-Path $env:USERPROFILE '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')
    $candidates += (Join-Path $env:LOCALAPPDATA 'dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe')
    foreach ($p in $candidates) {
        if ($p -and (Test-Path -LiteralPath $p -PathType Leaf)) {
            return (Resolve-Path -LiteralPath $p).Path
        }
    }
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd) { return $cmd.Source }
    return $null
}
