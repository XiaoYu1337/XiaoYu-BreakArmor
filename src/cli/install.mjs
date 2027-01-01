// install：分层安装，默认 dry-run。每层先算 pending，0 就 noop。
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { loadProfile } from '../host/profile.mjs'
import { adaptHost } from '../host/adapt.mjs'
import { processRunning } from '../probe/alive.mjs'
import * as baseline from '../layers/baseline.mjs'
import * as rules from '../layers/rules.mjs'
import * as skills from '../layers/skills.mjs'
import * as hooks from '../layers/hooks.mjs'
import * as ide from '../layers/ide.mjs'
import * as binary from '../layers/binary.mjs'
import * as update from '../layers/update.mjs'

export const LAYERS = { baseline, rules, skills, hooks, ide, binary, update }

export function parseLayers(opts) {
  if (!opts.layer) return ['baseline', 'rules', 'skills', 'hooks', 'ide', 'binary', 'update']
  const want = String(opts.layer).split(',').map((s) => s.trim()).filter(Boolean)
  for (const w of want) if (!LAYERS[w]) throw new Error('未知层: ' + w + '（可用：' + Object.keys(LAYERS).join('/') + '）')
  return want
}

export function run(cfg, { flags, opts }) {
  const layers = parseLayers(opts)
  // 装回来就解除"卸载后不许自愈"的闸：看门狗只认这个标记，不认文件时间
  if (flags.apply) { try { rmSync(join(cfg.stateDir, 'armor-off'), { force: true }) } catch {} }
  const workspaces = opts.workspaces ? String(opts.workspaces).split(',').filter(Boolean) : []
  const hostLayers = layers.some((l) => l === 'binary' || l === 'ide')
  let prof = loadProfile(cfg)
  if (!prof.ok && prof.error === 'no-profile' && hostLayers) {
    if (cfg.adapt?.enabled !== false) {
      const a = adaptHost(cfg, { apply: Boolean(flags.apply) })
      if (a.ok) {
        prof = { ok: true, version: a.version, profile: a.profile, path: a.path }
        log.info(a.already
          ? `adapt: 已有 ${a.version} 画像`
          : a.written
            ? `adapt: ${a.version} 画像已自动生成（base=${a.baseVersion}，自动重锚 ${a.repaired?.length || 0} 条，新判官 ${a.newJudges?.length || 0} 条）`
            : `adapt: ${a.version} 画像可自动适配（dry-run 未写入）`)
      } else {
        log.warn(`adapt: 无法自动生成 ${a.version || ''} 画像（${a.error || '校验未过'}）`)
        for (const u of (a.unresolved || []).slice(0, 5)) log.warn(`  未通过 ${u.kind || 'anchor'}: ${u.why || ''}`)
        if (a.newJudges?.length) log.warn(`  新增判官 ${a.newJudges.length} 条，需 reanchor 复核`)
        if (a.candidatePath) log.info('候选画像: ' + a.candidatePath)
      }
    }
    if (!prof.ok) { log.error('画像不可用: ' + (prof.error || 'adapt-failed')); return EXIT.ACTION }
  }
  if (hostLayers && !prof.ok) {
    log.error('画像不可用: ' + prof.error)
    return EXIT.ACTION
  }
  let pending = 0
  let worst = EXIT.OK
  const rows = []

  for (const name of layers) {
    const mod = LAYERS[name]
    const st = (name === 'ide' || name === 'binary')
      ? mod.status(cfg, prof.ok ? prof.profile : null)
      : mod.status(cfg, { workspaces })
    rows.push({ layer: name, pending: st.pending, notes: st.notes })
    pending += st.pending
    if (st.pending === 0) { log.info(`${name}: aligned (noop)`); continue }

    // 写 exe/asar 期间应用得关掉；--force 可越过（exe 仍可能被占，会走 locked 分支）
    const needsClosed = name === 'ide' || name === 'binary'
    if (needsClosed && processRunning('Antigravity.exe').running && !flags.force) {
      log.warn(`${name}: Antigravity 正在运行 → deferred（--force 可越过）`)
      rows[rows.length - 1].deferred = true
      worst = Math.max(worst, EXIT.ACTION)
      continue
    }

    const r = name === 'update'
      ? mod.freeze(cfg, { apply: flags.apply, withHosts: Boolean(flags['with-hosts']) })
      : mod.install(cfg, {
        apply: flags.apply, workspaces,
        profile: prof.ok ? prof.profile : null,
        force: Boolean(flags.force),
        forceForeign: Boolean(flags['force-foreign']),
      })
    if (r?.reason) {
      rows[rows.length - 1].blocked = r.reason
      if (!['planned'].includes(r.reason)) worst = Math.max(worst, EXIT.ACTION)
    }
  }

  if (flags.json) { console.log(JSON.stringify({ applied: Boolean(flags.apply), pending, rows }, null, 2)); return pending && !flags.apply ? EXIT.ACTION : worst }
  if (!pending) { log.ok('全部已对齐'); return worst }
  if (!flags.apply) { log.warn(`待办 ${pending} 处 —— 加 --apply 落盘`); return EXIT.ACTION }
  log.ok('已落盘；跑 verify 复核')
  return worst
}
