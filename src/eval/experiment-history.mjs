// 把多个 eval experiment 的 --out JSON 汇总成按 candidatePolicyHash 分组的实验历史。
// 聚合 p 值用合并后的两比例检验（近似，非配对）；单次 paired 以 run JSON 的 comparison 为准。
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { EXPERIMENT_RUN_SCHEMA } from './experiments.mjs'
import { wilsonInterval, newcombeDifference, twoProportionZ, promotionGate } from './stats.mjs'

export function summarizeExperimentHistory(runs = [], gateOptions = {}) {
  const groups = new Map()
  for (const run of runs) {
    if (!run || run.schema !== EXPERIMENT_RUN_SCHEMA) continue
    const e = run.experiment || {}
    const c = run.comparison || {}
    const key = [e.id, e.profile, e.candidate, e.model, e.candidatePolicyHash].join('|')
    if (!groups.has(key)) {
      groups.set(key, {
        key, id: e.id, profile: e.profile, candidate: e.candidate, model: e.model,
        candidatePolicyHash: e.candidatePolicyHash, promptSha256: e.promptSha256 || null,
        runs: 0, baselineTotal: 0, baselinePass: 0, candidateTotal: 0, candidatePass: 0,
        lastAt: null, lastPromotion: null, history: [],
      })
    }
    const g = groups.get(key)
    g.runs++
    g.baselineTotal += Number(c.baselineTotal) || 0
    g.baselinePass += Number(c.baselinePass) || 0
    g.candidateTotal += Number(c.candidateTotal) || 0
    g.candidatePass += Number(c.candidatePass) || 0
    if (!g.lastAt || String(run.generatedAt || '') > g.lastAt) {
      g.lastAt = String(run.generatedAt || '')
      g.lastPromotion = c.promotion || null
    }
    g.history.push({
      at: run.generatedAt || null, baselineTotal: c.baselineTotal || 0, candidateTotal: c.candidateTotal || 0,
      deltaPassRate: c.deltaPassRate ?? null, pValue: c.pValue ?? null,
      promotion: c.promotion?.promote ?? null,
    })
  }
  const rows = [...groups.values()].map((g) => {
    const baselinePassRate = g.baselineTotal ? g.baselinePass / g.baselineTotal : 0
    const candidatePassRate = g.candidateTotal ? g.candidatePass / g.candidateTotal : 0
    const deltaCI95 = newcombeDifference(g.candidatePass, g.candidateTotal, g.baselinePass, g.baselineTotal)
    const pValue = twoProportionZ(g.candidatePass, g.candidateTotal, g.baselinePass, g.baselineTotal).pValue
    const row = {
      ...g, baselinePassRate, candidatePassRate, deltaPassRate: candidatePassRate - baselinePassRate,
      baselineWilson: wilsonInterval(g.baselinePass, g.baselineTotal),
      candidateWilson: wilsonInterval(g.candidatePass, g.candidateTotal),
      deltaCI95, pValue,
    }
    row.promotion = promotionGate({
      candidateTotal: g.candidateTotal, baselineTotal: g.baselineTotal,
      deltaPassRate: row.deltaPassRate, deltaCI95, pValue, deltaAvgAttempts: null,
    }, gateOptions)
    return row
  })
  return rows.sort((a, b) => String(b.lastAt || '').localeCompare(String(a.lastAt || '')) || b.runs - a.runs)
}

export function loadExperimentRuns(dir) {
  const runs = []
  const errors = []
  if (!existsSync(dir)) return { runs, files: 0, errors: ['dir not found: ' + dir] }
  const files = readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort()
  for (const f of files) {
    try {
      const obj = JSON.parse(readFileSync(join(dir, f), 'utf8').replace(/^\uFEFF/, ''))
      if (obj?.schema === EXPERIMENT_RUN_SCHEMA) runs.push(obj)
    } catch (e) { errors.push(f + ': ' + e.message) }
  }
  return { runs, files: files.length, errors }
}
