// 启动宿主：必须经 WMI Create。
// 坑：从本会话（每条命令一个短命 pwsh）用 Start-Process 起的 GUI 子进程，
// 会随控制台作业结束被杀掉，表现为「应用静默退出、main.log 不写」。
import { execFileSync } from 'node:child_process'

export function launchApp(exePath, extraArgs = []) {
  const line = ['"' + exePath + '"', ...extraArgs].join(' ')
  const args = [
    '-NoProfile', '-NonInteractive', '-Command',
    `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${line}' }; $r.ProcessId`,
  ]
  const out = execFileSync('powershell.exe', args, { encoding: 'utf8', timeout: 30000 }).trim()
  return { pid: Number(out) || null }
}

export function isRunning(name = 'Antigravity.exe') {
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH'], { encoding: 'utf8' })
    return /\.exe/i.test(out) && !/no tasks/i.test(out)
  } catch { return false }
}

export function killApp(names = ['Antigravity.exe', 'language_server.exe']) {
  for (const n of names) {
    try { execFileSync('taskkill', ['/IM', n, '/F'], { stdio: 'ignore' }) } catch {}
  }
}
