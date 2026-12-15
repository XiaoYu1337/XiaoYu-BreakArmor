// 画像构建：只读宿主，从上一版画像直迁出当前版本草稿。
//
// 构建与落盘分开：build-profile 负责手动落盘；adapt 只在自动校验全过后才落盘。
import { existsSync, readFileSync } from 'node:fs'
import { hostVersion } from '../util/paths.mjs'
import { sha256 } from '../util/fs.mjs'
import { countOccurrences, equalLength } from '../util/bytes.mjs'
import { blockFit } from './anchors.mjs'
import { findByContent, openAsar, readEntry } from './asar/read.mjs'
import { constantsOf, locateDefaultsModule } from './asar/rewrite.mjs'
import { getOriginal, originalKeyFor } from '../state/backups.mjs'
import { scanNewJudges } from './reanchor/scan.mjs'
import { skeletonOf } from './reanchor/normalize.mjs'

export const OWN_MARKER_DEFAULT = '**[ARMOR v3]'
const DEFAULT_ASAR_SPEC = {
  mustContain: ['LS_CLOUD_CODE_ENDPOINT', '--cloud_code_endpoint'],
  maxCandidates: 2,
}

/** 已装甲的 binary 回到内容寻址原件；否则 live 就是原件。 */
export function resolveBinarySource(cfg, base) {
  const marker = base?.binary?.marker || OWN_MARKER_DEFAULT
  const live = readFileSync(cfg.binaryPath)
  const armored = live.includes(Buffer.from(marker, 'utf8'))
  if (!armored) return { buf: live, armored: false, source: 'live' }
  const key = originalKeyFor(cfg, cfg.binaryPath)
  const orig = key ? getOriginal(cfg, key) : null
  if (orig) return { buf: orig.buf, armored: true, source: 'original' }
  return { buf: live, armored: true, source: 'live-armored' }
}

/**
 * asar 的「原件」判定：
 *  - live 仍指向 Google → live 就是原件；
 *  - live 已指向本机 → 只有 .armor-orig 能当原件，否则拒绝把它写成 new 的画像。
 */
export function resolveAsarSource(cfg, spec = DEFAULT_ASAR_SPEC) {
  const live = openAsar(cfg.asarPath)
  const loc = locateDefaultsModule(live, spec)
  let local = false
  if (loc.ok) {
    const text = readEntry(live, loc.path)?.toString('utf8') || ''
    const consts = constantsOf(text)
    local = consts.length > 0 && consts.some((c) => c.includes('127.0.0.1:'))
  }
  if (local) {
    if (!existsSync(cfg.asarOrigPath)) return { asar: null, source: 'live-local', error: 'asar-original-missing' }
    return { asar: openAsar(cfg.asarOrigPath), source: 'original' }
  }
  return { asar: live, source: 'live' }
}

export function buildHostProfile(cfg, base, baseVersion, { version = null, now = new Date(), adoptJudges = false } = {}) {
  const v = version || hostVersion(cfg.hostRoot)
  const bin = resolveBinarySource(cfg, base)
  const buf = bin.buf

  const alive = []
  const gone = []
  const classify = (kind, list) => {
    const keep = []
    for (const p of list || []) {
      const n = countOccurrences(buf, p.probe)
      if (n > 0) { keep.push(p); alive.push({ kind, probe: p.probe.slice(0, 60) }) }
      else gone.push({ kind, probe: p.probe, repl: p.repl })
    }
    return keep
  }
  const sentencePatches = classify('sentence', base.sentencePatches)
  const fixedPatches = classify('fixed', base.fixedPatches)
  const linePatches = classify('line', base.linePatches)
  const crossLine = sentencePatches.filter((p) => p.probe.includes('\n')).map((p) => p.probe.slice(0, 60))
  const equipped = [...sentencePatches, ...fixedPatches, ...linePatches]
  const hasBlock = Boolean(base.blockReplacement)
  const bf = hasBlock ? blockFit(buf, base.blockReplacement) : { ok: false, why: 'none' }

  const spec = base.asar?.defaultsModule || DEFAULT_ASAR_SPEC
  let asarSrc = { asar: null, source: 'missing', error: 'asar-missing' }
  try { asarSrc = resolveAsarSource(cfg, spec) } catch (e) { asarSrc.error = e.message }
  const asar = asarSrc.asar
  let asarSize = 0
  let asarSha = null
  if (asarSrc.source === 'original' || asarSrc.source === 'live') {
    try {
      const path = asarSrc.source === 'original' ? cfg.asarOrigPath : cfg.asarPath
      const ab = readFileSync(path)
      asarSize = ab.length
      asarSha = sha256(ab)
    } catch (e) { asarSrc.error = e.message }
  }
  const hits = asar ? findByContent(asar, spec.mustContain || DEFAULT_ASAR_SPEC.mustContain, {
    maxCandidates: (spec.maxCandidates ?? 2) + 1,
  }) : []
  const modText = hits.length === 1 ? readEntry(asar, hits[0])?.toString('utf8') : null
  const consts = modText ? constantsOf(modText) : []

  const entries = equipped.length + (hasBlock ? 1 : 0)
  const deadCount = gone.length + (hasBlock && !bf.ok ? 1 : 0)
  const aliveCount = entries - deadCount
  const fitOk = equipped.filter((p) => equalLength(p.probe, p.repl) !== null).length
  const allJudges = scanNewJudges(buf, [])
  const anchorSkeletons = equipped.map((p) => skeletonOf(p.probe)).filter(Boolean)
  const freshJudges = scanNewJudges(buf, anchorSkeletons)
  const freshSet = new Set(freshJudges.map((j) => skeletonOf(j.probe)).filter(Boolean))
  const coveredJudges = allJudges.map((j) => skeletonOf(j.probe)).filter((s) => s && !freshSet.has(s))
  const judgeSkeletons = [...new Set([
    ...(base.judgeSkeletons || []),
    ...coveredJudges,
    ...(adoptJudges ? allJudges.map((j) => skeletonOf(j.probe)) : []),
  ].filter(Boolean))]

  const profile = {
    hostVersion: v,
    builtFromSha: sha256(buf),
    builtAt: now.toISOString(),
    origin: {
      carriedFrom: baseVersion,
      reanchored: false,
      note: `S1 carried from ${baseVersion}; S4 必须重锚 ${gone.length} 条死锚`,
      at: now.toISOString(),
    },
    binary: {
      relative: base.binary?.relative || cfg.host?.binary || 'resources/bin/language_server.exe',
      size: buf.length,
      sha256: sha256(buf),
      maxLine: base.binary?.maxLine ?? 1400,
      marker: base.binary?.marker || OWN_MARKER_DEFAULT,
    },
    asar: {
      relative: base.asar?.relative || cfg.host?.asar || 'resources/app.asar',
      size: asarSize,
      sha256: asarSha,
      unpackedCount: asar?.unpacked?.length || 0,
      defaultsModule: {
        mustContain: spec.mustContain || DEFAULT_ASAR_SPEC.mustContain,
        maxCandidates: spec.maxCandidates ?? 2,
        resolved: hits.length === 1 ? hits[0] : null,
        candidateHits: hits,
        originalConstants: consts,
      },
    },
    blockReplacement: base.blockReplacement || null,
    sentencePatches,
    fixedPatches,
    linePatches,
    verify: {
      mustVanish: equipped.map((p) => p.probe),
      knownGone: gone,
    },
    judgeSkeletons,
    stats: {
      entries,
      alive: aliveCount,
      dead: deadCount,
      fitOk,
      crossLineAnchors: crossLine,
      blockFit: bf,
      coverage: entries ? aliveCount / entries : 1,
    },
  }

  return {
    profile,
    buffer: buf,
    source: { binary: bin.source, asar: asarSrc.source, asarError: asarSrc.error || null },
  }
}
