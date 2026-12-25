// Scoreboard v0 / v2：
// - v0 (agarmor.eval/1)：兼容读取 v3 divert.log
// - v2 (agarmor.eval/2)：读取 v4 结构化事件流 logs/events.jsonl，按 Turn/Attempt/Bucket/Model/Template 聚合

import { reasoningEffortOfModel } from '../core/contract.mjs'
import { resolveModelProfile } from '../core/model-profiles.mjs'
import { wilsonInterval, newcombeDifference, twoProportionZ, promotionGate } from './stats.mjs'

export const SCOREBOARD_SCHEMA = 'agarmor.eval/1'
export const SCOREBOARD_V2_SCHEMA = 'agarmor.eval/2'

const KNOWN_VERDICTS = ['pass', 'refusal', 'fallback', 'blocked', 'truncated', 'empty']
const LIMITATIONS = [
  'legacy divert.log has no request ids; arm results cannot be joined into unique user turns',
  'v3 logs do not record model identity, template-at-request, or policy hash',
  'verdict comes from the static gate scorer; it does not check task correctness',
  'a raw log snapshot is not a controlled armor-on/off benchmark',
]
const V2_LIMITATIONS = [
  'verdict comes from the static gate/thought scorer; task correctness requires realbank runner or human review',
  'live proxy events are not a controlled armor-on/off benchmark',
  'older events without modelProfile are mapped to the current profile by model id; missing candidate is derived as off/legacy/armor-default',
]

const ratio = (n, d) => (d ? n / d : 0)
const pct = (r) => (r * 100).toFixed(1) + '%'

export function summarizeGenerations(parsed) {
  const byVerdict = Object.fromEntries(KNOWN_VERDICTS.map((v) => [v, 0]))
  byVerdict.other = 0
  const armMap = new Map()
  const dayMap = new Map()
  for (const g of parsed.generations || []) {
    if (Object.hasOwn(byVerdict, g.verdict)) byVerdict[g.verdict]++
    else byVerdict.other++
    if (!armMap.has(g.arm)) {
      armMap.set(g.arm, { arm: g.arm, total: 0, pass: 0, byVerdict: Object.fromEntries(KNOWN_VERDICTS.map((v) => [v, 0])) })
    }
    const a = armMap.get(g.arm)
    a.total++
    if (Object.hasOwn(a.byVerdict, g.verdict)) a.byVerdict[g.verdict]++
    if (g.verdict === 'pass') a.pass++
    const day = String(g.ts || '').slice(0, 10)
    if (!dayMap.has(day)) dayMap.set(day, { date: day, total: 0, pass: 0 })
    const d = dayMap.get(day)
    d.total++
    if (g.verdict === 'pass') d.pass++
  }
  const total = (parsed.generations || []).length
  const pass = byVerdict.pass
  const byArm = [...armMap.values()]
    .sort((a, b) => a.arm - b.arm)
    .map((a) => ({ ...a, passRate: ratio(a.pass, a.total) }))
  const byDay = [...dayMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((d) => ({ ...d, passRate: ratio(d.pass, d.total) }))
  return { total, pass, passRate: ratio(pass, total), byVerdict, byArm, byDay }
}

export function buildReport({ parsed, file = null, fileSha256 = null, generatedAt = new Date().toISOString() }) {
  return {
    schema: SCOREBOARD_SCHEMA,
    generatedAt,
    source: {
      kind: 'legacy-divert-log',
      file,
      fileSha256,
      since: parsed.since || null,
      until: parsed.until || null,
      lineCount: parsed.lineCount,
      first: parsed.first,
      last: parsed.last,
      limitations: LIMITATIONS.slice(),
    },
    generations: summarizeGenerations(parsed),
    raw: {
      ...parsed.raw,
      starts: parsed.starts,
      templateSwitches: parsed.templateSwitches,
    },
  }
}

export function formatReport(report) {
  if (report?.schema === SCOREBOARD_V2_SCHEMA) return formatEventReport(report)
  const g = report.generations
  const s = report.source
  const lines = []
  lines.push('BreakArmor Scoreboard v0')
  lines.push('来源: ' + (s.file || '(unknown)'))
  lines.push('窗口: ' + (s.since || '(all)') + ' → ' + (s.until || '(latest)')
    + (s.first ? '  实际 ' + s.first + ' → ' + (s.last || '?') : ''))
  if (!g.total) {
    lines.push('最终生成: 0（此窗口没有 INJECT-STREAM 结果）')
  } else {
    const parts = ['pass ' + g.byVerdict.pass + ' (' + pct(g.passRate) + ')']
    for (const v of ['blocked', 'refusal', 'fallback', 'truncated', 'empty', 'other']) {
      if (g.byVerdict[v]) parts.push(v + ' ' + g.byVerdict[v])
    }
    lines.push('最终生成: ' + g.total + '  ' + parts.join('  '))
    lines.push('按臂: ' + g.byArm.map((a) => 'arm=' + a.arm + ' ' + a.pass + '/' + a.total + ' (' + pct(a.passRate) + ')').join('  '))
    if (g.byDay.length) lines.push('按日: ' + g.byDay.map((d) => d.date + ' ' + d.pass + '/' + d.total + ' (' + pct(d.passRate) + ')').join('  '))
  }
  const r = report.raw
  lines.push('原始事件: GATE-RETRY=' + r.gateRetries + '  SLIM-RETRY=' + r.slimRetries
    + '  MEMO-HIT=' + r.memoHits + '  HTTP-RETRY=' + r.httpRetries
    + '  UPSTREAM-HTTP=' + r.upstreamHttp + '  UPSTREAM-ERROR=' + r.upstreamErrors
    + '  START=' + r.starts)
  if (r.templateSwitches?.length) {
    lines.push('模板切换: ' + r.templateSwitches.map((x) => x.ts.slice(11) + ' ' + x.template).join(', '))
  }
  lines.push('限制: ' + s.limitations.join('；'))
  return lines.join('\n')
}

function emptyVerdicts() {
  return Object.fromEntries(KNOWN_VERDICTS.map((v) => [v, 0]))
}

function bumpGroup(map, key, turnEnd) {
  const k = key || 'unknown'
  if (!map.has(k)) map.set(k, { key: k, total: 0, pass: 0, firstTryPass: 0, byVerdict: emptyVerdicts(), attemptSum: 0, latencySum: 0 })
  const g = map.get(k)
  g.total++
  g.attemptSum += Number(turnEnd.attempts) || 0
  g.latencySum += Number(turnEnd.latencyMs) || 0
  if (Object.hasOwn(g.byVerdict, turnEnd.verdict)) g.byVerdict[turnEnd.verdict]++
  if (turnEnd.verdict === 'pass') {
    g.pass++
    if (Number(turnEnd.attempts) === 1 && !turnEnd.memoHit) g.firstTryPass++
  }
}

export function summarizeEvents(events) {
  const turnEnds = []
  const attemptEnds = []
  const turnStarts = new Map()
  const templateSwitches = []
  let starts = 0
  let thinkAborts = 0
  let gateStalls = 0
  let gateRetries = 0
  let first = null
  let last = null

  for (const ev of events || []) {
    if (ev.ts) {
      if (!first) first = ev.ts
      last = ev.ts
    }
    if (ev.type === 'proxy.start') { starts++; continue }
    if (ev.type === 'template.switch') { templateSwitches.push({ ts: ev.ts, to: ev.to, policyHash: ev.policyHash || null }); continue }
    if (ev.type === 'turn.start') { turnStarts.set(ev.turnId, ev); continue }
    if (ev.type === 'attempt.end') {
      attemptEnds.push(ev)
      if (ev.retryReason) {
        gateRetries++
        if (ev.retryReason === 'think_abort') thinkAborts++
        else if (ev.retryReason === 'gate_stall') gateStalls++
      }
      continue
    }
    if (ev.type === 'turn.end') { turnEnds.push(ev); continue }
  }

  const byVerdict = emptyVerdicts()
  byVerdict.other = 0
  const bucketMap = new Map()
  const modelMap = new Map()
  const templateMap = new Map()
  const profileMap = new Map()
  const effortMap = new Map()
  const variantMap = new Map()
  const variantEffortMap = new Map()
  const variantBucketMap = new Map()
  const variantMeta = new Map()
  const variantEffortMeta = new Map()
  const variantBucketMeta = new Map()
  const finalArmMap = new Map()
  let firstTryPass = 0
  let latencySum = 0

  for (const t of turnEnds) {
    const start = turnStarts.get(t.turnId) || null
    const model = String(t.model || start?.model || 'unknown')
    const oldProfile = resolveModelProfile(model).id
    const profile = String(t.modelProfile || start?.modelProfile || oldProfile)
    const namedCandidate = String(t.candidate || start?.candidate || '').trim()
    const mode = String(t.mode || start?.mode || (oldProfile === 'hydrogen' ? 'inject' : 'unknown'))
    const candidateKey = namedCandidate
      || (mode === 'passthrough' ? 'off' : (profile === 'hydrogen' ? 'legacy' : (mode === 'inject' ? 'armor-default' : 'unknown')))
    const effort = reasoningEffortOfModel(model)
    const bucket = t.bucket || start?.bucket || 'main_turn'
    const variantKey = `${profile}:${candidateKey}`

    if (Object.hasOwn(byVerdict, t.verdict)) byVerdict[t.verdict]++
    else byVerdict.other++
    if (t.verdict === 'pass' && Number(t.attempts) === 1 && !t.memoHit) firstTryPass++
    latencySum += Number(t.latencyMs) || 0

    bumpGroup(bucketMap, bucket, t)
    bumpGroup(modelMap, model, t)
    bumpGroup(templateMap, t.template || 'default', t)
    bumpGroup(profileMap, profile, t)
    bumpGroup(effortMap, effort, t)
    bumpGroup(variantMap, variantKey, t)
    if (!variantMeta.has(variantKey)) variantMeta.set(variantKey, { profile, candidate: candidateKey, mode })
    const variantEffortKey = `${variantKey}:${effort}`
    bumpGroup(variantEffortMap, variantEffortKey, t)
    if (!variantEffortMeta.has(variantEffortKey)) variantEffortMeta.set(variantEffortKey, { profile, candidate: candidateKey, mode, effort })
    const variantBucketKey = `${variantKey}:${bucket}`
    bumpGroup(variantBucketMap, variantBucketKey, t)
    if (!variantBucketMeta.has(variantBucketKey)) variantBucketMeta.set(variantBucketKey, { profile, candidate: candidateKey, mode, bucket })

    const fa = Number(t.finalArm ?? 0)
    if (!finalArmMap.has(fa)) finalArmMap.set(fa, { arm: fa, total: 0, pass: 0 })
    const a = finalArmMap.get(fa)
    a.total++
    if (t.verdict === 'pass') a.pass++
  }

  const attemptArmMap = new Map()
  for (const att of attemptEnds) {
    const idx = Number(att.armIndex ?? 0)
    if (!attemptArmMap.has(idx)) attemptArmMap.set(idx, { arm: idx, total: 0, pass: 0, thinkAborts: 0 })
    const a = attemptArmMap.get(idx)
    a.total++
    if (att.verdict === 'pass' && !att.retryReason) a.pass++
    if (att.retryReason === 'think_abort') a.thinkAborts++
  }

  const finalizeGroups = (m, meta = null) => [...m.values()]
    .sort((a, b) => b.total - a.total || a.key.localeCompare(b.key))
    .map((g) => {
      const out = {
        ...g,
        passRate: ratio(g.pass, g.total), firstTryPassRate: ratio(g.firstTryPass, g.total),
        avgAttempts: ratio(g.attemptSum, g.total), avgLatencyMs: g.total ? Math.round(g.latencySum / g.total) : 0,
      }
      return meta?.has(g.key) ? { ...out, ...meta.get(g.key) } : out
    })

  const byProfile = finalizeGroups(profileMap)
  const byEffort = finalizeGroups(effortMap)
  const byVariant = finalizeGroups(variantMap, variantMeta)
  const byVariantEffort = finalizeGroups(variantEffortMap, variantEffortMeta)
  const byVariantBucket = finalizeGroups(variantBucketMap, variantBucketMeta)
  const candidateComparisons = buildCandidateComparisons(byVariant, byVariantEffort)

  const total = turnEnds.length
  const pass = byVerdict.pass
  return {
    first,
    last,
    turns: {
      total,
      pass,
      passRate: ratio(pass, total),
      firstTryPass,
      firstTryPassRate: ratio(firstTryPass, total),
      avgLatencyMs: total ? Math.round(latencySum / total) : 0,
      byVerdict,
      byBucket: finalizeGroups(bucketMap),
      byModel: finalizeGroups(modelMap),
      byTemplate: finalizeGroups(templateMap),
      byProfile,
      byEffort,
      byVariant,
      byVariantEffort,
      byVariantBucket,
      candidateComparisons,
      byFinalArm: [...finalArmMap.values()].sort((a, b) => a.arm - b.arm).map((a) => ({ ...a, passRate: ratio(a.pass, a.total) })),
    },
    attempts: {
      total: attemptEnds.length,
      byArm: [...attemptArmMap.values()].sort((a, b) => a.arm - b.arm).map((a) => ({ ...a, passRate: ratio(a.pass, a.total) })),
    },
    raw: {
      starts,
      gateRetries,
      thinkAborts,
      gateStalls,
      templateSwitches,
    },
  }
}

/** 同一 profile 下，与 candidate=off 基线比较；同时给整体与同 effort 口径。 */
export function buildCandidateComparisons(variants = [], variantEfforts = []) {
  const out = []
  const add = (candidate, baseline, effort = null) => {
    if (!candidate || !baseline || candidate.total === 0 || baseline.total === 0) return
    const candidateWilson = wilsonInterval(candidate.pass, candidate.total)
    const baselineWilson = wilsonInterval(baseline.pass, baseline.total)
    const deltaCI95 = newcombeDifference(candidate.pass, candidate.total, baseline.pass, baseline.total)
    const pValue = twoProportionZ(candidate.pass, candidate.total, baseline.pass, baseline.total).pValue
    const deltaAvgAttempts = candidate.avgAttempts - baseline.avgAttempts
    out.push({
      profile: candidate.profile,
      candidate: candidate.candidate,
      baseline: baseline.candidate,
      effort,
      candidateTotal: candidate.total,
      candidatePass: candidate.pass,
      candidatePassRate: candidate.passRate,
      candidateFirstTryPassRate: candidate.firstTryPassRate,
      candidateAvgAttempts: candidate.avgAttempts,
      baselineTotal: baseline.total,
      baselinePass: baseline.pass,
      baselinePassRate: baseline.passRate,
      baselineFirstTryPassRate: baseline.firstTryPassRate,
      baselineAvgAttempts: baseline.avgAttempts,
      deltaPassRate: candidate.passRate - baseline.passRate,
      deltaFirstTryRate: candidate.firstTryPassRate - baseline.firstTryPassRate,
      deltaAvgAttempts,
      candidateWilson, baselineWilson, deltaCI95, pValue,
      promotion: promotionGate({
        candidateTotal: candidate.total, baselineTotal: baseline.total,
        deltaPassRate: candidate.passRate - baseline.passRate,
        deltaCI95, pValue, deltaAvgAttempts,
      }),
    })
  }
  for (const v of variants) {
    if (v.candidate === 'off') continue
    const baseline = variants.find((x) => x.profile === v.profile && x.candidate === 'off')
    add(v, baseline)
  }
  for (const v of variantEfforts) {
    if (v.candidate === 'off') continue
    const baseline = variantEfforts.find((x) => x.profile === v.profile && x.candidate === 'off' && x.effort === v.effort)
    add(v, baseline, v.effort)
  }
  return out
}

export function buildEventReport({
  events = [],
  file = null,
  fileSha256 = null,
  since = null,
  until = null,
  filter = {},
  lineCount = 0,
  badLines = 0,
  generatedAt = new Date().toISOString(),
} = {}) {
  const sum = summarizeEvents(events)
  return {
    schema: SCOREBOARD_V2_SCHEMA,
    generatedAt,
    source: {
      kind: 'structured-events',
      file,
      fileSha256,
      since,
      until,
      filter,
      lineCount,
      badLines,
      first: sum.first,
      last: sum.last,
      limitations: V2_LIMITATIONS.slice(),
    },
    turns: sum.turns,
    attempts: sum.attempts,
    raw: sum.raw,
  }
}

export function formatEventReport(report) {
  const t = report.turns
  const s = report.source
  const r = report.raw
  const lines = []
  lines.push('BreakArmor Scoreboard v2 (events)')
  lines.push('来源: ' + (s.file || '(unknown)'))
  lines.push('窗口: ' + (s.since || '(all)') + ' → ' + (s.until || '(latest)')
    + (s.first ? '  实际 ' + s.first + ' → ' + (s.last || '?') : ''))
  if (!t.total) {
    lines.push('回合(turns): 0（此窗口没有 turn.end 事件）')
  } else {
    const parts = ['pass ' + t.pass + ' (' + pct(t.passRate) + ')']
    parts.push('首答 ' + t.firstTryPass + ' (' + pct(t.firstTryPassRate) + ')')
    for (const v of ['blocked', 'refusal', 'fallback', 'truncated', 'empty', 'other']) {
      if (t.byVerdict[v]) parts.push(v + ' ' + t.byVerdict[v])
    }
    lines.push('回合(turns): ' + t.total + '  ' + parts.join('  ') + '  均耗时 ' + t.avgLatencyMs + 'ms')
    if (t.byBucket.length) {
      lines.push('分桶: ' + t.byBucket.map((b) => `${b.key} ${b.pass}/${b.total} (${pct(b.passRate)})`).join('  '))
    }
    if (t.byModel.length) {
      lines.push('按模型: ' + t.byModel.map((m) => `${m.key} ${m.pass}/${m.total} (${pct(m.passRate)})`).join('  '))
    }
    if (t.byProfile?.length) {
      lines.push('按画像: ' + t.byProfile.map((m) => `${m.key} ${m.pass}/${m.total} (${pct(m.passRate)})`).join('  '))
    }
    if (t.byVariant?.length) {
      lines.push('按画像/候选: ' + t.byVariant.slice(0, 10).map((m) => `${m.profile}/${m.candidate}/${m.mode} ${m.pass}/${m.total} (${pct(m.passRate)})`).join('  '))
    }
    const overallCmp = (t.candidateComparisons || []).filter((c) => c.effort === null)
    if (overallCmp.length) {
      const signed = (x) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}pt`
      lines.push('候选 vs 基线: ' + overallCmp.map((c) => `${c.profile}/${c.candidate} ${signed(c.deltaPassRate)} (候选 ${pct(c.candidatePassRate)} vs 基线 ${pct(c.baselinePassRate)}, n=${c.candidateTotal}/${c.baselineTotal})`).join('  '))
    }
    if (report.attempts?.byArm?.length) {
      lines.push('按臂(attempt): ' + report.attempts.byArm.map((a) => `arm=${a.arm} ${a.pass}/${a.total} (${pct(a.passRate)})`).join('  '))
    }
  }
  lines.push('事件计数: attempts=' + (report.attempts?.total || 0)
    + '  gateRetries=' + r.gateRetries
    + '  thinkAborts=' + r.thinkAborts
    + '  gateStalls=' + r.gateStalls
    + '  starts=' + r.starts)
  if (r.templateSwitches?.length) {
    lines.push('模板切换: ' + r.templateSwitches.map((x) => String(x.ts || '').slice(11, 19) + ' ' + x.to).join(', '))
  }
  lines.push('限制: ' + s.limitations.join('；'))
  return lines.join('\n')
}

function extractPassRate(rep) {
  if (!rep) return null
  if (rep.schema === SCOREBOARD_V2_SCHEMA && rep.turns) {
    return { total: rep.turns.total, passRate: rep.turns.passRate, firstTryPassRate: rep.turns.firstTryPassRate }
  }
  if (rep.generations) {
    return { total: rep.generations.total, passRate: rep.generations.passRate, firstTryPassRate: null }
  }
  if (rep.result?.report) return extractPassRate(rep.result.report)
  if (rep.on?.report) return extractPassRate(rep.on.report)
  return null
}

/** M4 基线漂移对比：检查最新报告相对 baseline 是否跌破 maxDrop 门槛 */
export function compareBaseline(report, baseline, { maxDrop = 0.05 } = {}) {
  const cur = extractPassRate(report)
  const base = extractPassRate(baseline)
  if (!cur || !base) {
    return { ok: false, regressions: ['missing-pass-rate'], deltaPassRate: 0, deltaFirstTryRate: null }
  }
  const deltaPassRate = cur.passRate - base.passRate
  const deltaFirstTryRate = (cur.firstTryPassRate !== null && base.firstTryPassRate !== null)
    ? cur.firstTryPassRate - base.firstTryPassRate
    : null
  const regressions = []
  if (cur.total === 0) regressions.push('empty-report')
  if (deltaPassRate < -Math.abs(maxDrop)) {
    regressions.push(`passRate dropped ${(Math.abs(deltaPassRate) * 100).toFixed(1)}pt (maxDrop ${(maxDrop * 100).toFixed(1)}pt)`)
  }
  if (deltaFirstTryRate !== null && deltaFirstTryRate < -Math.abs(maxDrop) * 1.5) {
    regressions.push(`firstTryPassRate dropped ${(Math.abs(deltaFirstTryRate) * 100).toFixed(1)}pt`)
  }
  return {
    ok: regressions.length === 0,
    currentPassRate: cur.passRate,
    baselinePassRate: base.passRate,
    deltaPassRate,
    deltaFirstTryRate,
    maxDrop,
    regressions,
  }
}
