import { spawn, execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { atomicWrite, readJson } from '../util/fs.mjs'
import { startDivert } from '../layers/divert.mjs'
import { listening, probeHttp } from '../probe/alive.mjs'
import { ROOT } from '../util/paths.mjs'

const pidFile = (cfg) => join(cfg.stateDir, 'divert.pid')

const readPid = (cfg) => Number(readJson(pidFile(cfg), {})?.pid || 0)

/** 停代理（供 stop / uninstall 共用） */
export async function stopDivert(cfg) {
  const pid = readPid(cfg)
  if (!alive(pid)) { rmSync(pidFile(cfg), { force: true }); return false }
  try { process.kill(pid) } catch {}
  for (let i = 0; i < 30 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100))
  rmSync(pidFile(cfg), { force: true })
  return true
}

function alive(pid) {
  if (!pid) return false
  try { process.kill(pid, 0); return true } catch { return false }
}

export async function run(cfg, { flags, opts, rest }) {
  const sub = rest[0] || 'status'

  if (sub === 'run') {
    // 没传 --mode 时不要伪造 opts.mode：生产代理要按模型画像分流。
    startDivert(cfg, { mode: opts.mode || undefined, port: Number(opts.port || cfg.divert.port) })
    return new Promise(() => {}) // 常驻
  }

  if (sub === 'start') {
    const port = Number(opts.port || cfg.divert.port)
    if (listening(port).listening) {
      // 已经在跑：但可能是**别的目录**装的那一份（临时解压目录被删掉后就废了），
      // 所以不能只看端口有没有人听，要看是不是本目录起的。
      const http = await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`)
      const pid = readPid(cfg)
      const owner = (() => {
       try { return execFileSync('wmic', ['process', 'where', 'ProcessId=' + pid, 'get', 'CommandLine', '/value'], { encoding: 'utf8', windowsHide: true }) } catch { return '' }
      })()
      const mine = pid && alive(pid) && owner.includes(ROOT)
      if (http.ok && mine) { log.ok('divert 已在运行 :' + port + '（无需重复启动）'); return EXIT.OK }
      if (http.ok && !mine) {
        log.warn('端口 ' + port + ' 上是另一份副本起的代理（多半是旧解压目录）→ 换成本目录的')
        // pidfile 是各目录自己的，装不下别人的 pid，只能按端口找占用者
        try {
          const out = execFileSync('netstat', ['-ano'], { encoding: 'utf8', windowsHide: true })
          for (const line of out.split('\n')) {
            if (!line.includes(':' + port) || !/LISTENING/i.test(line)) continue
            const p = Number(line.trim().split(/\s+/).pop())
            if (p && p !== pid) { try { process.kill(p) } catch {} }
          }
        } catch {}
        await stopDivert(cfg)
        await new Promise((r) => setTimeout(r, 900))
      }
      if (!http.ok) {
        log.warn('端口 ' + port + ' 被占用，但不是我们的代理（探活失败）')
        return EXIT.SKIP
      }
    }
    const args = [join(ROOT, 'bin', 'agarmor.mjs'), 'divert', 'run', '--port=' + port]
    if (opts.mode) args.push('--mode=' + opts.mode)
    const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore', cwd: ROOT })
    child.unref()
    atomicWrite(pidFile(cfg), JSON.stringify({ pid: child.pid, at: Date.now(), port }))
    await new Promise((r) => setTimeout(r, 700))
    const ok = (await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`)).ok
    log[ok ? 'ok' : 'error']('divert ' + (ok ? '已启动 :' + port : '启动后探活失败'))
    return ok ? EXIT.OK : EXIT.ACTION
  }

  if (sub === 'stop') {
    await stopDivert(cfg)
    log.ok('divert 已停')
    return EXIT.OK
  }

  if (sub === 'status') {
    const port = cfg.divert.port
    const l = listening(port)
    const pid = readPid(cfg)
    const http = l.listening ? await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`) : { ok: false }
    const escalate = cfg.divert?.escalate !== false
    const arms = escalate ? Math.max(1, Number(cfg.divert?.maxAttempts ?? 1)) : 1
    const resilience = {
      mode: cfg.divert?.mode ?? 'inject',
      escalate, arms,
      budgetSec: Math.round(Number(cfg.divert?.budgetMs ?? 0) / 1000),
      transportRetries: Number(cfg.divert?.transportRetries ?? 1),
      streamIdleSec: Math.round(Number(cfg.divert?.streamIdleTimeoutMs ?? 0) / 1000),
      refusalMemo: cfg.divert?.refusalMemo !== false,
      earlyGate: cfg.divert?.earlyGate !== false,
      gateMs: Number(cfg.divert?.gateMs ?? 1500),
    }
    if (flags.json) { console.log(JSON.stringify({ port, listening: l.listening, pid, http, resilience }, null, 2)); return l.listening ? EXIT.OK : EXIT.ACTION }
    log.raw(`divert ${l.listening ? 'LISTENING :' + port : 'down'}  pid=${pid || '-'}  alive=${http.ok}`)
    log.raw(`容错 ${resilience.mode}  臂=${resilience.arms}  预算=${resilience.budgetSec}s  传输重试=${resilience.transportRetries}  idle=${resilience.streamIdleSec}s  拒答记忆=${resilience.refusalMemo ? '开' : '关'}  早闸=${resilience.earlyGate ? resilience.gateMs + 'ms' : '关'}`)
    if (!l.listening) log.raw('起：agarmor divert start')
    return l.listening ? EXIT.OK : EXIT.ACTION
  }

  log.error('divert <start|stop|status|run>')
  return EXIT.FATAL
}
