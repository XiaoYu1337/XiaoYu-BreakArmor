// 自动适配：无当前版本画像时，从上一版 carried 直接生成 + 高置信自动重锚。
//
// 自动模式的边界（宁可停，也不静默降级）：
//  - 只接受唯一命中、打分达到 accept 档的重锚候选；
//  - 原生块补丁、asar 原件/默认模块、全部锚点必须过关；
//  - 相对上一版出现新判官时默认停下，交给 reanchor 人工复核。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { hostVersion, profilePath } from '../util/paths.mjs'
import { readJson, writeJson } from '../util/fs.mjs'
import { buildHostProfile } from './profile-build.mjs'
import { candidateFor } from './reanchor/candidate.mjs'
import { scoreCandidate } from './reanchor/score.mjs'
import { applyAccepted } from './reanchor/accept.mjs'
import { scanNewJudges } from './reanchor/scan.mjs'
import { skeletonOf } from './reanchor/normalize.mjs'

const VERSION_RE = /^\d+(?:\.\d+)*$/

export function compareVersions(a, b) {
  const pa = String(a).split('.').map(Number)
  const pb = String(b).split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

/** 取不高于当前宿主版本的最高 carried 画像，作为自动适配的出发点。 */
export function pickCarriedProfile(cfg, version) {
  const dir = cfg.carriedDir || join(cfg.profileDir, '..', '_carried')
  let best = null
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue
      const v = name.slice(0, -5)
      if (!VERSION_RE.test(v) || compareVersions(v, version) > 0) continue
      if (!best || compareVersions(v, best.version) > 0) best = { version: v, path: join(dir, name) }
    }
  } catch { return null }
  if (!best) return null
  const profile = readJson(best.path, null)
  return profile?.hostVersion ? { ...best, profile } : null
}

export const allPatches = (profile) => [
  ...(profile.sentencePatches || []),
  ...(profile.fixedPatches || []),
  ...(profile.linePatches || []),
]

/** 重算统计，保证 applyAccepted 之后的 coverage / dead 与条目一致。 */
export function refreshStats(profile) {
  const patches = allPatches(profile)
  const hasBlock = Boolean(profile.blockReplacement)
  const blockOk = !hasBlock || Boolean(profile.stats?.blockFit?.ok)
  const entries = patches.length + (hasBlock ? 1 : 0)
  const gone = profile.verify?.knownGone?.length || 0
  const dead = gone + (hasBlock && !blockOk ? 1 : 0)
  profile.stats ||= {}
  profile.stats.entries = entries
  profile.stats.dead = dead
  profile.stats.alive = Math.max(0, entries - dead)
  profile.stats.coverage = entries ? profile.stats.alive / entries : 1
  return profile
}

/** 对死锚自动试候选；只有唯一命中且 accept 档的才接受，全部记成行级锚。 */
export function autoRepairAnchors(buf, profile, { minScore = 80 } = {}) {
  const gone = profile.verify?.knownGone || []
  const maxLine = profile.binary?.maxLine ?? 1400
  const covered = allPatches(profile).map((p) => p.probe)
  const accepted = []
  const unresolved = []

  for (const raw of gone) {
    const entry = typeof raw === 'string' ? { kind: 'sentence', probe: raw, repl: '' } : raw
    const c = candidateFor(buf, { probe: entry.probe, repl: entry.repl }, { maxLine, covered })
    if (!c.ok) {
      unresolved.push({ kind: entry.kind || 'sentence', probe: entry.probe, why: c.why })
      continue
    }
    const s = scoreCandidate(c, { maxLine })
    if (s.band !== 'accept' || s.score < minScore) {
      unresolved.push({ kind: entry.kind || 'sentence', probe: entry.probe, why: `score:${s.score}/${s.band}` })
      continue
    }
    accepted.push({ kind: 'line', oldProbe: entry.probe, probe: c.probe, repl: c.repl })
    covered.push(c.probe)
  }

  let next = profile
  if (accepted.length) {
    next = applyAccepted(profile, accepted).profile
    refreshStats(next)
  }
  return {
    profile: next,
    accepted: accepted.map((a) => ({ probe: a.probe, oldProbe: a.oldProbe })),
    unresolved,
  }
}

/** 相对上一版画像，找出没见过的判官段落。 */
export function findNewJudges(buf, baseProfile) {
  const covered = [
    ...allPatches(baseProfile).map((p) => skeletonOf(p.probe)),
    ...(baseProfile.judgeSkeletons || []),
  ]
  return scanNewJudges(buf, covered)
}

/**
 * 为当前宿主版本自动生成画像。
 * @returns {{ok:boolean, version:string, baseVersion?:string, profile?:object, path?:string,
 *            written?:boolean, already?:boolean, unresolved?:Array, newJudges?:Array,
 *            repaired?:Array, error?:string, candidatePath?:string}}
 */
export function adaptHost(cfg, {
  apply = false,
  now = new Date(),
  minScore = cfg.adapt?.minScore ?? 80,
  minCoverage = cfg.adapt?.minCoverage ?? 1,
  failOnNewJudges = cfg.adapt?.failOnNewJudges !== false,
} = {}) {
  if (!cfg.hostRoot) return { ok: false, error: 'host-not-found' }
  const version = hostVersion(cfg.hostRoot)
  if (!version) return { ok: false, error: 'host-version-unknown' }

  const path = profilePath(cfg, version)
  if (existsSync(path)) {
    const profile = readJson(path, null)
    if (profile) return { ok: true, already: true, version, path, profile, written: false, baseVersion: profile.origin?.carriedFrom }
    return { ok: false, version, error: 'profile-unreadable', path }
  }

  const base = pickCarriedProfile(cfg, version)
  if (!base) return { ok: false, version, error: 'no-carried-profile' }

  let built
  try {
    built = buildHostProfile(cfg, base.profile, base.version, { version, now })
  } catch (e) {
    return { ok: false, version, baseVersion: base.version, error: 'build-failed:' + (e?.message || e) }
  }

  const newJudges = findNewJudges(built.buffer, base.profile)
  const repair = autoRepairAnchors(built.buffer, built.profile, { minScore })
  const next = repair.profile
  const unresolved = [...repair.unresolved]
  const builtStats = next.stats || {}
  if (next.blockReplacement && !builtStats.blockFit?.ok) {
    unresolved.push({ kind: 'block', probe: '', why: builtStats.blockFit?.why || 'block-not-fit' })
  }
  if (built.source.asarError) unresolved.push({ kind: 'asar', probe: '', why: built.source.asarError })
  const modHits = next.asar?.defaultsModule?.candidateHits?.length ?? 0
  if (modHits !== 1) unresolved.push({ kind: 'asar-defaults', probe: '', why: `candidates:${modHits}` })

  const coverage = next.stats?.coverage ?? 0
  const coveredEnough = coverage >= Math.min(1, Math.max(0, Number(minCoverage)))
  const judgeGate = !failOnNewJudges || newJudges.length === 0
  const ok = unresolved.length === 0 && coveredEnough && judgeGate

  if (ok) {
    next.origin = {
      carriedFrom: base.version,
      reanchored: repair.accepted.length > 0,
      at: now.toISOString(),
      note: `自动适配自 ${base.version}：${next.stats.alive}/${next.stats.entries} 存活`
        + (repair.accepted.length ? `，自动重锚 ${repair.accepted.length} 条` : '，无死锚')
        + (newJudges.length ? `，含 ${newJudges.length} 条新判官（按配置放行）` : '，无新判官'),
    }
  }

  let written = false
  let candidatePath = null
  if (apply) {
    if (ok) {
      writeJson(path, next)
      const carriedDir = cfg.carriedDir || join(cfg.profileDir, '..', '_carried')
      writeJson(join(carriedDir, version + '.json'), next)
      written = true
    } else {
      candidatePath = join(cfg.profileDir, version, 'profile.candidate.json')
      writeJson(candidatePath, next)
    }
  }

  return {
    ok, already: false, version, baseVersion: base.version, path, profile: next,
    written, repaired: repair.accepted, unresolved, newJudges: newJudges.map((j) => j.probe),
    coverage, candidatePath,
  }
}
