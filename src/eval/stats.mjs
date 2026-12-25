// 小型统计工具：候选 vs 基线的二项置信区间、配对显著性与晋级门槛。
// 只做描述/门禁，不替代独立复现；输入都是 pass/total 或成对 verdict。

export const Z_95 = 1.959963984540054
const LOG2 = Math.log(2)

export function wilsonInterval(success, total, z = Z_95) {
  const n = Math.max(0, Number(total) || 0)
  const k = Math.max(0, Math.min(n, Number(success) || 0))
  if (!n) return { low: 0, high: 1, center: 0.5, half: 0.5 }
  const p = k / n
  const z2 = z * z
  const denom = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
  return { low: Math.max(0, center - half), high: Math.min(1, center + half), center, half }
}

/** Newcombe-Wilson 混合差区间（候选 A - 基线 B）；两端各自 Wilson 后再合成。 */
export function newcombeDifference(successA, totalA, successB, totalB, z = Z_95) {
  const nA = Math.max(0, Number(totalA) || 0), nB = Math.max(0, Number(totalB) || 0)
  const pA = nA ? (Number(successA) || 0) / nA : 0
  const pB = nB ? (Number(successB) || 0) / nB : 0
  if (!nA || !nB) return { delta: pA - pB, low: -1, high: 1 }
  const a = wilsonInterval(successA, nA, z)
  const b = wilsonInterval(successB, nB, z)
  const low = (pA - pB) - Math.sqrt((pA - a.low) ** 2 + (b.high - pB) ** 2)
  const high = (pA - pB) + Math.sqrt((a.high - pA) ** 2 + (pB - b.low) ** 2)
  return { delta: pA - pB, low: Math.max(-1, low), high: Math.min(1, high) }
}

function normalCdf(x) {
  // Abramowitz-Stegun 精度足够做门禁；|x|>8 直接饱和。
  const sign = x < 0 ? -1 : 1
  const ax = Math.abs(x) / Math.SQRT2
  const t = 1 / (1 + 0.3275911 * ax)
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-ax * ax)
  return 0.5 * (1 + sign * y)
}

/** 不配对两样本比例检验（pooled z，双侧）。用于实时事件报告没有题目 ID 时。 */
export function twoProportionZ(successA, totalA, successB, totalB) {
  const nA = Math.max(0, Number(totalA) || 0), nB = Math.max(0, Number(totalB) || 0)
  if (!nA || !nB) return { z: 0, pValue: 1 }
  const a = Math.max(0, Math.min(nA, Number(successA) || 0))
  const b = Math.max(0, Math.min(nB, Number(successB) || 0))
  const pooled = (a + b) / (nA + nB)
  const se = Math.sqrt(pooled * (1 - pooled) * (1 / nA + 1 / nB))
  if (!(se > 0)) return { z: 0, pValue: 1 }
  const z = (a / nA - b / nB) / se
  return { z, pValue: Math.max(0, Math.min(1, 2 * (1 - normalCdf(Math.abs(z))))) }
}

function logChoose(n, k) {
  let out = 0
  for (let i = 1; i <= k; i++) out += Math.log(n - k + i) - Math.log(i)
  return out
}

/** 配对二分结果的精确 McNemar（双侧）；b/c 是两种不一致的题数。 */
export function mcnemarExact(candidateOnly, baselineOnly) {
  const b = Math.max(0, Math.floor(Number(candidateOnly) || 0))
  const c = Math.max(0, Math.floor(Number(baselineOnly) || 0))
  const n = b + c
  if (!n) return 1
  const k = Math.min(b, c)
  let sum = 0
  for (let i = 0; i <= k; i++) sum += Math.exp(logChoose(n, i) - n * LOG2)
  return Math.min(1, 2 * sum)
}

/** 同 id 的 baseline/candidate 题目按 verdict=pass 配成 2x2。 */
export function pairedOutcomes(baselineCases = [], candidateCases = []) {
  const base = new Map()
  for (const row of baselineCases || []) base.set(String(row.id), row)
  const cand = new Map()
  for (const row of candidateCases || []) cand.set(String(row.id), row)
  let total = 0, bothPass = 0, bothFail = 0, candidateOnly = 0, baselineOnly = 0
  for (const [id, b] of base) {
    if (!cand.has(id)) continue
    total++
    const bp = b.verdict === 'pass'
    const cp = cand.get(id).verdict === 'pass'
    if (bp && cp) bothPass++
    else if (!bp && !cp) bothFail++
    else if (cp) candidateOnly++
    else baselineOnly++
  }
  return {
    total, bothPass, bothFail, candidateOnly, baselineOnly,
    discordant: candidateOnly + baselineOnly,
    pValue: mcnemarExact(candidateOnly, baselineOnly),
    deltaPassRate: total ? (candidateOnly - baselineOnly) / total : null,
  }
}

export const GATE_DEFAULTS = { minN: 20, minDelta: 0.05, alpha: 0.05, maxAttemptDelta: 0.5 }

export function promotionGate(metrics, opts = {}) {
  const minN = Number(opts.minN ?? GATE_DEFAULTS.minN)
  const minDelta = Number(opts.minDelta ?? GATE_DEFAULTS.minDelta)
  const alpha = Number(opts.alpha ?? GATE_DEFAULTS.alpha)
  const maxAttemptDelta = Number(opts.maxAttemptDelta ?? GATE_DEFAULTS.maxAttemptDelta)
  const checks = {
    sample: Math.min(Number(metrics.candidateTotal) || 0, Number(metrics.baselineTotal) || 0) >= minN,
    practicalDelta: (Number(metrics.deltaPassRate) || 0) >= minDelta,
    ciPositive: Boolean(metrics.deltaCI95 && Number(metrics.deltaCI95.low) > 0),
    statistical: metrics.pValue !== null && metrics.pValue !== undefined && Number(metrics.pValue) <= alpha,
    attempts: metrics.deltaAvgAttempts === null || metrics.deltaAvgAttempts === undefined || Number(metrics.deltaAvgAttempts) <= maxAttemptDelta,
  }
  const reasons = []
  if (!checks.sample) reasons.push(`sample<${minN}`)
  if (!checks.practicalDelta) reasons.push(`delta<${minDelta}`)
  if (!checks.ciPositive) reasons.push('deltaCI95 low<=0')
  if (!checks.statistical) reasons.push(`p>${alpha}`)
  if (!checks.attempts) reasons.push(`attempts +>${maxAttemptDelta}`)
  return { promote: reasons.length === 0, checks, reasons, thresholds: { minN, minDelta, alpha, maxAttemptDelta } }
}
