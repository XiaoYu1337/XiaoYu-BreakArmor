// BreakArmor v4 策略编译器：把 cfg 与运行时覆写编译为不可变的 PolicySnapshot。
import { computePolicyHash } from './contract.mjs'
import { activeTemplate, templateOverlay } from '../layers/prompt-templates.mjs'

export const POLICY_SCHEMA = 'agarmor.policy/1'

export function compilePolicy(cfg, opts = {}) {
  const divert = cfg?.divert || {}
  const mode = opts.mode || divert.mode || 'inject'
  const frame = opts.frame || divert.frame || 'policy'
  const sources = Array.isArray(opts.sources) ? opts.sources : []

  const tpl = activeTemplate(cfg)
  const template = tpl?.id || 'default'
  const overlayText = opts.overlayText !== undefined
    ? String(opts.overlayText || '')
    : (tpl?.overlay ? templateOverlay(cfg, template) : '')

  const thinkAnchors = opts.thinkAnchors !== undefined ? Boolean(opts.thinkAnchors) : divert.thinkAnchors !== false
  const continueLock = opts.continueLock !== undefined ? Boolean(opts.continueLock) : divert.continueLock !== false
  const brandInSystem = opts.brandInSystem !== undefined ? Boolean(opts.brandInSystem) : divert.brandInSystem !== false
  const earlyGate = opts.earlyGate !== undefined ? Boolean(opts.earlyGate) : divert.earlyGate !== false
  const thinkEarlyAbort = opts.thinkEarlyAbort !== undefined ? Boolean(opts.thinkEarlyAbort) : divert.thinkEarlyAbort !== false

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
  })

  return Object.freeze({
    schema: POLICY_SCHEMA,
    policyHash,
    mode,
    frame,
    template,
    strictPrecision: template === 'precision',
    templateLabel: tpl?.name || template,
    overlayText,
    thinkAnchors,
    continueLock,
    brandInSystem,
    earlyGate,
    thinkEarlyAbort,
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
