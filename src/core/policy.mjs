// BreakArmor v4 策略编译器：把 cfg、模型画像与运行时覆写编译为不可变的 PolicySnapshot。
import { existsSync, readFileSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { computePolicyHash } from './contract.mjs'
import { LEGACY_MODEL_PROFILE, resolveModelProfile } from './model-profiles.mjs'
import { activeTemplate, resolveTemplateRef, templateOverlay } from '../layers/prompt-templates.mjs'
import { normalizeContextPrimeMode } from '../layers/context-prime.mjs'

export const POLICY_SCHEMA = 'agarmor.policy/1'

function readModelPromptFile(cfg, relative) {
  if (!relative || !cfg.assetsDir) return ''
  try {
    const root = resolve(cfg.assetsDir)
    const p = resolve(root, relative)
    if (!p.startsWith(root + sep) || !existsSync(p)) return ''
    return readFileSync(p, 'utf8').trim()
  } catch { return '' }
}

/**
 * 未传 model 时保留旧的“全局策略”行为（兼容旧测试/显式 --mode）；
 * 代理生产路径总会传 model，因此未登记模型会进入 passthrough。
 */
export function compilePolicy(cfg, opts = {}) {
  const divert = cfg?.divert || {}
  const requestedMode = opts.mode || divert.mode || 'inject'
  const sources = Array.isArray(opts.sources) ? opts.sources : []
  const model = String(opts.model || '').trim()
  const legacyRequest = !model || opts.ignoreModelProfile === true
  const profile = legacyRequest
    ? { ...LEGACY_MODEL_PROFILE, armorEnabled: requestedMode !== 'passthrough' }
    : resolveModelProfile(model, cfg)

  const armorWanted = opts.armorEnabled !== undefined ? Boolean(opts.armorEnabled) : profile.armorEnabled
  const active = requestedMode !== 'passthrough' && armorWanted
  const mode = active ? requestedMode : 'passthrough'
  const legacyProfile = active && Boolean(profile.legacy)

  let frame = 'none'
  let template = 'none'
  let tplSpec = null
  let modelPromptText = ''
  if (active && legacyProfile) {
    frame = opts.frame || divert.frame || 'policy'
    tplSpec = activeTemplate(cfg)
    template = tplSpec?.id || 'default'
  } else if (active) {
    // 独立模型跑道：只用画像自己指定的完整 frame/template，不读取全局模板状态。
    modelPromptText = readModelPromptFile(cfg, profile.promptFile)
    if (modelPromptText) {
      // 独立完整 prompt 文件默认独占，不叠 Hydrogen frame；
      // 开启 allowTemplateOverlay=true 后可叠加模型无关的模板2精度门，template='inherit' 时跟随全局模板切换。
      frame = 'none'
      if (profile.allowTemplateOverlay === true) {
        const reqTpl = opts.template !== undefined ? opts.template : (profile.template || 'inherit')
        if (reqTpl === 'none') {
          template = 'none'
        } else if (reqTpl === 'inherit') {
          tplSpec = activeTemplate(cfg)
          template = tplSpec?.id || 'default'
        } else {
          tplSpec = resolveTemplateRef(reqTpl)
          template = tplSpec?.id || 'none'
        }
      } else {
        template = 'none'
      }
    } else {
      frame = profile.frame || 'protocol'
      const reqTpl = opts.template !== undefined ? opts.template : (profile.template || 'none')
      if (reqTpl === 'inherit') {
        tplSpec = activeTemplate(cfg)
        template = tplSpec?.id || 'default'
      } else {
        template = reqTpl
        tplSpec = resolveTemplateRef(template)
      }
    }
  }

  const overlayText = opts.overlayText !== undefined
    ? String(opts.overlayText || '')
    : (active && template !== 'none' && (profile.allowTemplateOverlay === true || !modelPromptText)
      ? templateOverlay(cfg, template, 'main_turn', { legacyProfile }) : '')

  const chooseFlag = (optKey, profileKey, legacyDefault) => {
    if (opts[optKey] !== undefined) return Boolean(opts[optKey])
    if (legacyProfile) return legacyDefault
    return Boolean(profile[profileKey])
  }
  const thinkAnchors = chooseFlag('thinkAnchors', 'thinkAnchors', divert.thinkAnchors !== false)
  const continueLock = chooseFlag('continueLock', 'continueLock', divert.continueLock !== false)
  const brandInSystem = chooseFlag('brandInSystem', 'brandInSystem', divert.brandInSystem !== false)
  const earlyGate = chooseFlag('earlyGate', 'earlyGate', divert.earlyGate !== false)
  const thinkEarlyAbort = chooseFlag('thinkEarlyAbort', 'thinkEarlyAbort', divert.thinkEarlyAbort !== false)
  const autoNeutralReframe = chooseFlag('autoNeutralReframe', 'autoNeutralReframe', divert.autoNeutralReframe === true)
  const contextPrime = opts.contextPrime !== undefined
    ? normalizeContextPrimeMode(opts.contextPrime)
    : (legacyProfile ? normalizeContextPrimeMode(divert.contextPrime ?? 'off') : normalizeContextPrimeMode(profile.contextPrime ?? 'off'))

  const configuredMax = Math.max(1, Number(opts.maxAttempts ?? divert.maxAttempts ?? 3) || 1)
  const profileMax = profile.maxAttempts == null
    ? configuredMax
    : Math.max(1, Number(profile.maxAttempts) || 1)
  const maxAttempts = active ? Math.min(configuredMax, profileMax) : 1
  const retryOnBlocked = active && Boolean(profile.retryOnBlocked)

  const policyHash = computePolicyHash({
    mode,
    frame,
    template,
    overlayText,
    thinkAnchors,
    continueLock,
    brandInSystem,
    earlyGate,
    sourcesCount: sources.length,
    modelProfile: profile.id + (profile.candidate ? ':' + profile.candidate : ''),
    maxAttempts,
    retryOnBlocked,
    autoNeutralReframe,
    contextPrime,
    modelPromptText,
  })

  return Object.freeze({
    schema: POLICY_SCHEMA,
    policyHash,
    mode,
    model: model || null,
    profileId: profile.id,
    profileFamily: profile.family || 'unknown',
    profileStatus: profile.status || null,
    profileReason: profile.reason || null,
    candidate: profile.candidate || null,
    promptFile: profile.promptFile || null,
    legacyProfile,
    armorEnabled: active,
    maxAttempts,
    retryOnBlocked,
    frame,
    template,
    strictPrecision: active && template === 'precision',
    templateLabel: tplSpec?.name || template || 'none',
    overlayText,
    modelPromptText,
    thinkAnchors,
    continueLock,
    brandInSystem,
    earlyGate,
    thinkEarlyAbort,
    autoNeutralReframe,
    contextPrime,
    gateMaxBytes: Number(divert.gateMaxBytes ?? 4096),
    gateMaxMs: Number(divert.gateMs ?? 1500),
    gateFlushChars: Number(divert.gateFlushChars ?? 120),
    gateBudgetMs: Number(divert.gateBudgetMs ?? 20000),
    gateArms: Number(divert.gateArms ?? 3),
    gateThinkMaxBytes: Number(divert.gateThinkMaxBytes ?? 32768),
    gateThinkMaxMs: Number(divert.gateThinkMaxMs ?? 8000),
    ctxSlim: divert.ctxSlim !== false,
    ctxSlimMinBytes: Number(divert.ctxSlimMinBytes ?? 200000),
    ctxSlimKeepTurns: Number(divert.ctxSlimKeepTurns ?? 8),
    ctxSlimPartChars: Number(divert.ctxSlimPartChars ?? 400),
    ctxWarnBytes: Number(divert.ctxWarnBytes ?? 2 * 1024 * 1024),
  })
}
