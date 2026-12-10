// 看门狗：防"中途掉装甲"
//
// 中途掉装甲只有两种来源：
//  1) **代理进程没了**（崩溃 / 端口被抢 / 被任务管理器结束）—— asar 还指向 127.0.0.1，
//     于是每个请求都打到一个死端口，表现为"网络错误 / 账号设置失败 / 一直 Working"。
//     这是会话中途最常见的一种"掉"。
//  2) **宿主文件被换过**（升级、重装 Antigravity、修复安装）—— exe 的判官补丁与 asar 的改道
//     一起回到官方原样，界面看起来正常，但装甲已经没了。
//
// 处置：每 3 分钟一次（计划任务），只做两件便宜的事 ——
//  · 探活：代理不在就拉起来；
//  · 签名：exe/asar 的 size+mtime 变了就跑 `ensure --apply` 自愈（有 15 分钟退避，不刷盘）。
// 卸载之后绝不自动装回来：uninstall 会写 `state/armor-off`，install 清掉它。
import { existsSync, statSync, appendFileSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { EXIT } from '../util/args.mjs'
import { ROOT } from '../util/paths.mjs'
import { readJson, writeJson } from '../util/fs.mjs'
import { log } from '../util/log.mjs'
import { listening, probeHttp } from '../probe/alive.mjs'
import { readStamp } from '../state/stamp.mjs'

export const armorOffPath = (cfg) => join(cfg.stateDir, 'armor-off')
const watchdogStatePath = (cfg) => join(cfg.stateDir, 'watchdog.json')

/** 宿主签名：size + mtime。升级/重装/修复安装都会改它，正常跑不会变 */
export function hostSignature(cfg) {
  const sig = (p) => {
    try { const s = statSync(p); return Math.floor(s.size) + ':' + Math.floor(s.mtimeMs) } catch { return '-' }
  }
  return sig(cfg.binaryPath || '') + '|' + sig(cfg.asarPath || '')
}

/** 装甲是否处于"已装"状态：戳在、且卸载没把它标成 cleared */
export function armorInstalled(cfg) {
  const st = readStamp(cfg)
  return Boolean(st && st.cleared !== true && Object.keys(st.layers || {}).length)
}

async function defaultAlive(cfg) {
  const port = cfg.divert?.port ?? 50100
  if (!listening(port).listening) return false
  const r = await probeHttp(`http://127.0.0.1:${port}/__agarmor_alive`, { timeoutMs: 3000 })
  return Boolean(r.ok)
}

async function defaultStartProxy(cfg) {
  // 走同一套 CLI 决策（端口上是不是本目录那份、要不要接管、pidfile），别在狗里重写一遍
  const m = await import('./divert.mjs')
  const code = await m.run(cfg, { flags: {}, opts: {}, rest: ['start'] })
  if (code !== EXIT.OK) throw new Error('divert-start-code=' + code)
}

function defaultReconcile() {
  // 必须走 CLI：ensure 是 MUTATING，靠 state/lock 跟安装/卸载互斥，别在进程内直调
  try {
    execFileSync(process.execPath, [join(ROOT, 'bin', 'agarmor.mjs'), 'ensure', '--apply'], {
      cwd: ROOT, stdio: 'ignore', windowsHide: true, timeout: 180000,
    })
    return 0
  } catch (e) {
    return typeof e?.status === 'number' ? e.status : 1
  }
}

/**
 * 一次看门狗循环。依赖全部可注入 —— 测试里不碰真端口、不真跑 ensure。
 * 返回 { ok, actions: string[], off?, skipped? }
 */
export async function runWatchdog(cfg, deps = {}) {
  const now = deps.now ?? Date.now()
  const out = { at: new Date(now).toISOString(), actions: [], ok: true }
  const say = (msg) => {
    try {
      mkdirSync(cfg.logDir, { recursive: true })
      appendFileSync(join(cfg.logDir, 'watchdog.log'), new Date(now).toISOString() + ' ' + msg + '\n')
    } catch {}
  }

  if (existsSync(armorOffPath(cfg))) return { ...out, off: true }
  if (!armorInstalled(cfg)) return { ...out, skipped: 'not-installed' }

  const alive = await (deps.isAlive || (() => defaultAlive(cfg)))()
  if (!alive) {
    out.actions.push('start-proxy')
    try { await (deps.startProxy || (() => defaultStartProxy(cfg)))() }
    catch (e) { out.ok = false; out.actions.push('start-failed:' + (e?.message || e)) }
  }

  const sig = deps.hostSignature ? deps.hostSignature() : hostSignature(cfg)
  const st = readJson(watchdogStatePath(cfg), {}) || {}
  const retryMs = Number(cfg.watchdog?.retryMs ?? 15 * 60 * 1000)
  const next = { ...st, at: now }

  if (sig && st.hostSig && st.hostSig !== sig) {
    const wait = deps.force === true ? 0 : retryMs
    if (now - Number(st.lastAttempt || 0) >= wait) {
      const code = await (deps.reconcile || (() => defaultReconcile()))()
      out.actions.push('reconcile:' + code)
      next.lastAttempt = now
      if (code === EXIT.OK) next.hostSig = sig
      // 3=冷却/跳过 不算故障；其余非零留着重试
      if (code !== EXIT.OK && code !== EXIT.SKIP) out.ok = false
    } else {
      out.actions.push('reconcile-wait')
    }
  } else if (sig && !st.hostSig) {
    // 第一次见到：只记账，不立刻打补丁（安装刚对齐过，没必要再写一遍）
    next.hostSig = sig
  }

  try { writeJson(watchdogStatePath(cfg), next) } catch {}
  if (out.actions.length) say(out.actions.join(' ') + ' ok=' + out.ok)
  return out
}

export async function run(cfg, { flags = {} } = {}) {
  const r = await runWatchdog(cfg, { force: Boolean(flags.force) })
  if (flags.json) { console.log(JSON.stringify(r, null, 2)); return r.ok ? EXIT.OK : EXIT.ACTION }
  if (r.off) log.raw('watchdog: 已卸载（armor-off），不动手')
  else if (r.skipped) log.raw('watchdog: ' + r.skipped)
  else if (!r.actions.length) log.raw('watchdog: 正常')
  else log.raw('watchdog: ' + r.actions.join(' ') + (r.ok ? '' : '  ← 需处理'))
  return r.ok ? EXIT.OK : EXIT.ACTION
}

export const cleanStop = (cfg) => {
  // 给测试/维护用：清掉状态与卸载标记，不影响已装层
  try { rmSync(watchdogStatePath(cfg), { force: true }) } catch {}
  try { rmSync(armorOffPath(cfg), { force: true }) } catch {}
}
