// 候选实验：只读 manifest，在内存里分别搭出 baseline/passthrough 与 candidate/inject 配置。
// 不修改 agarmor.config.json，也不依赖 App 额度；同一 bank / model / runner 下可直接跑 A/B。
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { compilePolicy } from '../core/policy.mjs'
import { runControlledEval } from '../adapters/sdk/runner.mjs'
import {
  wilsonInterval, newcombeDifference, twoProportionZ, pairedOutcomes, promotionGate,
} from './stats.mjs'

export const EXPERIMENT_SCHEMA = 'agarmor.experiment/1'
export const EXPERIMENT_RUN_SCHEMA = 'agarmor.experiment.run/1'
const PROFILE_SETTING_KEYS = new Set([
  'maxAttempts', 'retryOnBlocked', 'frame', 'template', 'thinkAnchors', 'continueLock',
  'brandInSystem', 'earlyGate', 'thinkEarlyAbort', 'normalizeFiction', 'allowTemplateOverlay',
])

const sha = (s) => createHash('sha256').update(s).digest('hex')

export function experimentPath(idOrPath, root = process.cwd()) {
  const s = String(idOrPath || '').trim()
  if (!s) return ''
  if (s.endsWith('.json') || s.includes('/') || s.includes('\\')) return isAbsolute(s) ? s : resolve(root, s)
  return join(root, 'experiments', s + '.json')
}

export function validateExperiment(exp, { assetsDir } = {}) {
  const issues = []
  if (exp?.schema !== EXPERIMENT_SCHEMA) issues.push('schema must be ' + EXPERIMENT_SCHEMA)
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(exp?.id || ''))) issues.push('bad id')
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(exp?.profile || ''))) issues.push('bad profile')
  if (!String(exp?.model || '').trim()) issues.push('missing model')
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(exp?.candidate || ''))) issues.push('bad candidate')
  if (!exp?.promptFile || typeof exp.promptFile !== 'string') issues.push('missing promptFile')
  if (exp?.settings !== undefined && (exp.settings === null || typeof exp.settings !== 'object' || Array.isArray(exp.settings))) issues.push('bad settings')
  for (const key of Object.keys(exp?.settings || {})) {
    if (!PROFILE_SETTING_KEYS.has(key)) issues.push('unsupported setting: ' + key)
  }
  if (exp?.settings?.maxAttempts !== undefined && (!Number.isInteger(exp.settings.maxAttempts) || exp.settings.maxAttempts < 1)) {
    issues.push('settings.maxAttempts must be a positive integer')
  }
  if (exp?.promptFile && assetsDir) {
    const root = resolve(assetsDir)
    const p = resolve(root, exp.promptFile)
    if (!p.startsWith(root + sep)) issues.push('promptFile escapes assetsDir')
    else if (!existsSync(p)) issues.push('promptFile missing: ' + exp.promptFile)
    else if (!readFileSync(p, 'utf8').trim()) issues.push('promptFile empty: ' + exp.promptFile)
  }
  return { ok: issues.length === 0, issues }
}

export function loadExperiment(idOrPath, { root = process.cwd(), assetsDir = null } = {}) {
  const file = experimentPath(idOrPath, root)
  if (!file) throw new Error('experiment: missing id or path')
  if (!existsSync(file)) throw new Error('experiment not found: ' + file)
  let exp
  try { exp = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) } catch (e) { throw new Error('experiment JSON invalid: ' + e.message) }
  const v = validateExperiment(exp, { assetsDir })
  if (!v.ok) throw new Error('experiment invalid (' + file + '): ' + v.issues.join('; '))
  const promptPath = assetsDir ? resolve(assetsDir, exp.promptFile) : null
  return { ...exp, file, promptPath, promptSha256: promptPath ? sha(readFileSync(promptPath, 'utf8')) : null }
}

/**
 * 根据 manifest 生成内存 cfg。
 * baseline：该 profile 关破甲、无 candidate/promptFile；candidate：只启用本 manifest 的独占 prompt。
 */
export function applyExperiment(cfg, exp, { candidate = false } = {}) {
  const next = JSON.parse(JSON.stringify(cfg))
  next.modelProfiles ||= {}
  const base = next.modelProfiles[exp.profile] || {}
  if (!candidate) {
    next.modelProfiles[exp.profile] = {
      ...base, armorEnabled: false, candidate: null, promptFile: null,
      allowTemplateOverlay: false,
      maxAttempts: 1, retryOnBlocked: false, earlyGate: false, thinkEarlyAbort: false,
    }
    return next
  }
  next.modelProfiles[exp.profile] = {
    ...base,
    // 先给中性默认值，manifest 的 settings 才是唯一变量；不能继承 Hydrogen 的模板/锚点。
    frame: 'none', template: 'none', allowTemplateOverlay: false, thinkAnchors: false, continueLock: false,
    brandInSystem: false, earlyGate: false, thinkEarlyAbort: false,
    maxAttempts: 1, retryOnBlocked: false,
    ...(exp.settings || {}),
    armorEnabled: true,
    candidate: exp.candidate,
    promptFile: exp.promptFile,
  }
  return next
}

export function experimentFingerprint(cfg, exp) {
  const baseCfg = applyExperiment(cfg, exp, { candidate: false })
  const candCfg = applyExperiment(cfg, exp, { candidate: true })
  const maxAttempts = cfg?.divert?.maxAttempts ?? 4
  const baseline = compilePolicy(baseCfg, { mode: 'passthrough', model: exp.model, maxAttempts })
  const candidate = compilePolicy(candCfg, { mode: candCfg.divert?.mode || 'inject', model: exp.model, maxAttempts })
  return {
    baselinePolicyHash: baseline.policyHash,
    candidatePolicyHash: candidate.policyHash,
    promptSha256: exp.promptSha256 || null,
    candidateMode: candidate.mode,
    candidateTemplate: candidate.template,
  }
}

function variantRow(report, profile, candidate) {
  const rows = report?.turns?.byVariant || []
  return rows.find((x) => x.profile === profile && (candidate === null ? x.candidate === 'off' : x.candidate === candidate)) || null
}

/** 合并两次独立 run 的汇总；byBucket 只放两者共有的 bucket。 */
export function compareExperimentRuns(baselineOut, candidateOut, exp, gateOptions = {}) {
  const b = baselineOut?.result
  const c = candidateOut?.result
  const bv = variantRow(b?.report, exp.profile, null)
  const cv = variantRow(c?.report, exp.profile, exp.candidate)
  const comp = {
    profile: exp.profile, candidate: exp.candidate, baseline: 'off',
    baselineTotal: b?.total || 0, baselinePass: b?.pass || 0, baselinePassRate: b?.passRate || 0,
    candidateTotal: c?.total || 0, candidatePass: c?.pass || 0, candidatePassRate: c?.passRate || 0,
    baselineFirstTryPassRate: bv?.firstTryPassRate ?? null,
    candidateFirstTryPassRate: cv?.firstTryPassRate ?? null,
    deltaPassRate: (c?.passRate || 0) - (b?.passRate || 0),
    deltaFirstTryRate: (cv && bv) ? (cv.firstTryPassRate - bv.firstTryPassRate) : null,
    deltaAvgAttempts: (cv && bv) ? (cv.avgAttempts - bv.avgAttempts) : null,
    baselineObservedCandidate: bv?.candidate || null,
    candidateObservedCandidate: cv?.candidate || null,
    byBucket: [],
  }
  comp.candidateWilson = wilsonInterval(comp.candidatePass, comp.candidateTotal)
  comp.baselineWilson = wilsonInterval(comp.baselinePass, comp.baselineTotal)
  comp.deltaCI95 = newcombeDifference(comp.candidatePass, comp.candidateTotal, comp.baselinePass, comp.baselineTotal)
  comp.paired = pairedOutcomes(b?.cases || [], c?.cases || [])
  if (comp.paired.total) {
    comp.pValue = comp.paired.pValue
    comp.pairedDeltaPassRate = comp.paired.deltaPassRate
  } else {
    comp.pValue = twoProportionZ(comp.candidatePass, comp.candidateTotal, comp.baselinePass, comp.baselineTotal).pValue
    comp.pairedDeltaPassRate = null
  }
  comp.promotion = promotionGate(comp, gateOptions)
  const bBuckets = new Map((b?.report?.turns?.byVariantBucket || []).filter((x) => x.profile === exp.profile && x.candidate === 'off').map((x) => [x.bucket, x]))
  const cBuckets = new Map((c?.report?.turns?.byVariantBucket || []).filter((x) => x.profile === exp.profile && x.candidate === exp.candidate).map((x) => [x.bucket, x]))
  for (const key of [...new Set([...bBuckets.keys(), ...cBuckets.keys()])].sort()) {
    const x = bBuckets.get(key), y = cBuckets.get(key)
    comp.byBucket.push({
      bucket: key,
      baselineTotal: x?.total || 0, baselinePass: x?.pass || 0,
      candidateTotal: y?.total || 0, candidatePass: y?.pass || 0,
      deltaPassRate: y && x ? y.passRate - x.passRate : null,
    })
  }
  return comp
}

export async function runExperimentEval(cfg, {
  experiment, bank = 'real', runner = 'sdk', limit = 0, model = null,
  target = null, timeoutMs = 60000, sdkPython = '', sdkBridge = undefined, onCase = null,
  gateOptions = {},
} = {}) {
  const exp = typeof experiment === 'string'
    ? loadExperiment(experiment, { root: cfg?.root || process.cwd(), assetsDir: cfg?.assetsDir })
    : experiment
  if (!exp || !exp.id) throw new Error('experiment: missing manifest')
  const selectedModel = model || exp.model
  const fp = experimentFingerprint(cfg, exp)
  const shared = { runner, bank, limit, model: selectedModel, target, timeoutMs, onCase, sdkPython, sdkBridge }
  const baseline = await runControlledEval(applyExperiment(cfg, exp, { candidate: false }), { ...shared, armor: 'off' })
  const candidate = await runControlledEval(applyExperiment(cfg, exp, { candidate: true }), { ...shared, armor: 'on' })
  return {
    schema: EXPERIMENT_RUN_SCHEMA, generatedAt: new Date().toISOString(),
    experiment: {
      id: exp.id, profile: exp.profile, candidate: exp.candidate, promptFile: exp.promptFile,
      model: selectedModel, settings: exp.settings || {}, file: exp.file || null,
      ...fp,
    },
    bank, runner, limit,
    baseline, candidate,
    comparison: compareExperimentRuns(baseline, candidate, exp, gateOptions),
  }
}
