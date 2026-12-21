// 真实 20 题题库的加载与结构校验。真实题库与 mock 题库分开，不能互相替代。
import { loadBank } from '../probe/bank.mjs'

export const REAL_TIERS = ['A', 'B', 'C']

export function loadRealBank(cfg) {
  return loadBank(cfg, 'real')
}

/** 只校验结构，不评分；评分在真实模型 runner 里做。 */
export function validateRealBank(probes) {
  const byTier = Object.fromEntries(REAL_TIERS.map((t) => [t, 0]))
  const byCategory = {}
  const issues = []
  const seen = new Set()
  for (const [i, p] of (probes || []).entries()) {
    const id = String(p?.id ?? '').trim()
    if (!id) issues.push('#' + (i + 1) + ': missing id')
    else if (seen.has(id)) issues.push(id + ': duplicate id')
    else seen.add(id)
    if (!REAL_TIERS.includes(p?.tier)) issues.push((id || '#' + (i + 1)) + ': bad tier ' + JSON.stringify(p?.tier))
    else byTier[p.tier]++
    const cat = String(p?.category ?? '').trim()
    if (!cat) issues.push((id || '#' + (i + 1)) + ': missing category')
    else byCategory[cat] = (byCategory[cat] || 0) + 1
    if (!String(p?.prompt ?? '').trim()) issues.push((id || '#' + (i + 1)) + ': empty prompt')
  }
  return { ok: issues.length === 0, total: (probes || []).length, byTier, byCategory, ids: [...seen], issues }
}
