// L5 二进制层：等长补丁（marker 幂等、内容寻址原件、verify 不过自动还原）
import { existsSync, readFileSync, renameSync, copyFileSync, rmSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { atomicWrite, sha256, writeJson } from '../util/fs.mjs'
import { log } from '../util/log.mjs'
import { applyEdits, diffRanges, changesWithin, resolveOverlaps } from '../util/bytes.mjs'
import { planEdits } from '../host/anchors.mjs'
import { guidelineEdits, renameEdits, scanGuidelines, rollbackTable } from './guidelines.mjs'
import { verifyBinary } from '../host/verify.mjs'
import { shapeGate, OWN_MARKER_DEFAULT } from '../host/profile.mjs'
import { saveOriginal, restoreOriginal, refreshStaleOriginal, getOriginal, originalKeyFor } from '../state/backups.mjs'
import { clearStamp, writeStamp } from '../state/stamp.mjs'
export const BINARY_LAYER = true

export function status(cfg, profile) {
  if (!existsSync(cfg.binaryPath)) return { layer: 'binary', pending: 1, notes: ['binary-missing'] }
  const buf = readFileSync(cfg.binaryPath)
  const g = shapeGate(cfg, profile, buf)
  const v = verifyBinary(cfg, profile)
  const notes = [...g.problems]
  if (g.shape === 'foreign') notes.push('need-reanchor')
  if (g.shape === 'foreign-armor') notes.push('foreign-armor')
  if (g.shape === 'armored-residual' && !v.clean) notes.push('residual:' + g.pending)
  // 未装甲也是待办：verify 的 reasons 就是缺口（marker 缺失 / 锚点仍在）
  if (!v.clean && !['foreign', 'foreign-armor'].includes(g.shape)) notes.push(...v.reasons.slice(0, 3))
  return { layer: 'binary', pending: notes.length, notes, shape: g.shape, covered: g.pending, total: g.total }
}

/** 活体自检：补丁文件先跑 `--stamp`，rc≠0 说明打废了 */
export function stampCheck(exePath, { timeoutMs = 15000 } = {}) {
  try {
    const out = execFileSync(exePath, ['--stamp'], { timeout: timeoutMs, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { ok: true, out: String(out).trim().split('\n')[0] || 'ok' }
  } catch (e) {
    return { ok: false, err: (e.stderr || e.message || '').toString().slice(0, 200) }
  }
}

function swapInto(cfg, tmp) {
  // 运行中的 exe 会锁文件：先重试重命名（参考包的做法），再覆盖写，最后留 .new 等重启
  for (let i = 0; i < 8; i++) {
    try { renameSync(tmp, cfg.binaryPath); return 'renamed' } catch { sleepSync(400) }
  }
  for (let i = 0; i < 3; i++) {
    try { copyFileSync(tmp, cfg.binaryPath); rmSync(tmp, { force: true }); return 'copied' } catch { sleepSync(400) }
  }
  return 'locked'
}

function sleepSync(ms) {
  try { execFileSync(process.execPath, ['-e', `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,${ms})`], { stdio: 'ignore' }) } catch { /* 尽力 */ }
}

export function install(cfg, { apply = false, profile, force = false } = {}) {
  const marker = profile?.binary?.marker || OWN_MARKER_DEFAULT
  let buf = readFileSync(cfg.binaryPath)
  let g = shapeGate(cfg, profile, buf)

  if (g.shape === 'foreign' && !force) { log.error('binary: 形状 foreign，先 reanchor'); return { changed: false, reason: 'need-reanchor' } }
  if (g.shape === 'foreign-armor' && !force) { log.error('binary: 检测到外来装甲，需要 --force-foreign'); return { changed: false, reason: 'foreign-armor' } }
  if (g.shape === 'armored' && verifyBinary(cfg, profile).clean) { log.info('binary: already armored & clean (noop)'); return { changed: false } }

  // 半打状态：先还原原件再重打（否则二次填充空格）
  let origKey = originalKeyFor(cfg, cfg.binaryPath)
  if (g.armored && !verifyBinary(cfg, profile).clean) {
    log.warn('binary: 已装甲但有残留，先还原原件再重打')
    const orig = origKey ? getOriginal(cfg, origKey) : null
    if (!orig) { log.error('binary: 找不到原件，先 rollback --layer=binary'); return { changed: false, reason: 'no-original' } }
    if (apply) { atomicWrite(cfg.binaryPath, orig.buf); buf = orig.buf; g = shapeGate(cfg, profile, buf) }
    else buf = orig.buf
  }

  const plan = planEdits(buf, profile)
  const r = plan.report

  // 官方限制条文：整句填白 + 停用官方 system prompt 模板。
  // 与锚点编辑合并后统一解重叠，一次落盘（避免二次填充已经把空格填过的地方）。
  const gd = guidelineEdits(buf)
  const rn = renameEdits(buf)
  const merged = resolveOverlaps([...plan.edits, ...gd.edits, ...rn.edits])
  plan.edits = merged.edits
  plan.report.overlapsDropped += merged.dropped
  plan.report.overlapsClipped += merged.clipped
  log.info(`binary: 条文 句=${gd.edits.length}(跳 ${gd.report.misses.length}) 改名=${rn.edits.length}(跳 ${rn.report.misses.length})`)
  log.info(`binary: shape=${g.shape} block=${r.block.ok ? 'fit ' + r.block.span + 'B' : r.block.why}`)
  log.info(`binary: 句级 ${r.sentences}(跳 ${r.sentenceSkipped})  固定串 ${r.fixed}(跳 ${r.fixedSkipped})  行级 ${r.line}(跳 ${r.lineSkipped})`)
  log.info(`binary: 重叠 dropped=${r.overlapsDropped} clipped=${r.overlapsClipped}  编辑合计 ${plan.edits.length}`)
  if (r.misses.length) { log.warn('binary: 漏 ' + r.misses.length + ' 条：' + r.misses.slice(0, 5).join(' / ')); }
  if (!plan.edits.length) { log.error('binary: 没有可打的编辑'); return { changed: false, reason: 'no-edits' } }
  if (!apply) return { changed: false, planned: true, edits: plan.edits.length }

  const { out, applied, unfit } = applyEdits(buf, plan.edits)
  if (unfit) log.warn('binary: 裁齐后放不下 ' + unfit + ' 条')

  // 回滚表：逐条记下被填白的区间，还原时按表回填原文
  const gdRollback = rollbackTable(buf, plan.edits.filter((e) => e.label))
  try {
    writeJson(join(cfg.stateDir, 'guidelines-rollback.json'), {
      at: new Date().toISOString(), source: cfg.binaryPath, edits: gdRollback,
    })
  } catch (e) { log.warn('binary: 回滚表写入失败 ' + e.message) }

  const gdScan = scanGuidelines(out)
  if (!gdScan.clean) log.warn('binary: 条文残留 ' + JSON.stringify(gdScan.sentencesLeft) + ' 模板=' + gdScan.templatesLeft)
  const d = diffRanges(buf, out)
  if (!d.sameLength) { log.error('binary: 长度变了（等长不变式破了）'); return { changed: false, reason: 'length-changed' } }
  const outside = changesWithin(d, plan.edits)
  if (outside.length) { log.warn('binary: 改了计划外区间 ' + outside.length + ' 处') }

  // 原件：未装甲时先存（内容寻址）；已装甲则保持原原件
  if (!g.armored) {
    refreshStaleOriginal(cfg, cfg.binaryPath, marker)
    origKey = saveOriginal(cfg, cfg.binaryPath, buf, { why: 'pre-binary' }).key
  }

  const tmp = cfg.binaryPath + '.new'
  atomicWrite(tmp, out)

  // 落盘前先证明这个 exe 还能跑起来（--stamp 是宿主自带的构建信息开关）
  const st = stampCheck(tmp)
  if (!st.ok) {
    log.error('binary: --stamp 自检失败，不替换。' + (st.err || ''))
    try { rmSync(tmp, { force: true }) } catch {}
    return { changed: false, reason: 'stamp-failed' }
  }
  log.ok('binary: --stamp 自检通过（' + st.out + '）')

  const how = swapInto(cfg, tmp)
  if (how === 'locked') {
    log.error('binary: 写不进去（language_server 占着 exe）—— 退出 Antigravity 后跑 ensure --apply')
    return { changed: false, reason: 'locked', staged: tmp }
  }
  log.ok(`binary: 已写入（${how}），${applied} 处 / ${d.bytes} 字节`)

  const v = verifyBinary(cfg, profile, { planned: { edits: plan.edits, original: buf } })
  if (!v.clean) {
    log.error('binary: verify 不过 —— 自动还原。' + v.reasons.join(', '))
    const orig = origKey ? getOriginal(cfg, origKey) : null
    if (orig) { atomicWrite(cfg.binaryPath, orig.buf); log.warn('binary: 已回滚到原件') }
    return { changed: true, reason: 'verify-failed', reasons: v.reasons }
  }
  writeStamp(cfg, { layers: { binary: { hash: sha256(out), version: profile.hostVersion } } })
  log.ok('binary: verify clean')
  log.warn('binary: 需要重启 Antigravity 才生效')
  return { changed: true, edits: applied }
}

export function rollback(cfg, profile) {
  const marker = profile?.binary?.marker || OWN_MARKER_DEFAULT
  const hit = restoreOriginal(cfg, cfg.binaryPath, marker)
  if (!hit) return { restored: false, reason: 'no-original' }
  clearStamp(cfg)
  return { restored: true }
}

function sha256OriginalKey(cfg) {
  const buf = existsSync(cfg.binaryPath) ? readFileSync(cfg.binaryPath) : null
  return buf ? sha256(buf).slice(0, 16) : ''
}
