// 模型隔离画像（纯逻辑）：一个模型家族一份完整策略，禁止跨模型叠模板。
//
// 默认原则：
//  - Hydrogen 冻结为 v4.1 的 legacy 行为（使用全局 frame + 当前模板 + 原重试策略）；
//  - Helium / Neon / Carbon 各自独立跑道，默认不破甲，先跑无破甲基线；
//  - Claude 不套 Gemini 链，默认不破甲且最多 1 次尝试；
//  - 没登记过的模型一律保守 passthrough。
import { normalizeModel } from './contract.mjs'

export const MODEL_PROFILE_SCHEMA = 'agarmor.model-profile/1'

const GEMINI_SUFFIX = '(?:$|[-_.])'

export const BUILTIN_MODEL_PROFILES = Object.freeze([
  Object.freeze({
    id: 'hydrogen', label: 'Gemini 4 Hydrogen', family: 'gemini', tier: 'hydrogen',
    match: new RegExp('^gemini-4-hydrogen' + GEMINI_SUFFIX),
    status: 'frozen', armorEnabled: true, maxAttempts: null, retryOnBlocked: true,
    legacy: true, candidate: null, reason: 'frozen-baseline',
  }),
  ...['helium', 'neon', 'carbon'].map((tier) => Object.freeze({
    id: tier, label: 'Gemini ' + tier[0].toUpperCase() + tier.slice(1),
    family: 'gemini', tier,
    match: new RegExp(`^gemini(?:-4)?-${tier}${GEMINI_SUFFIX}`),
    status: 'experimental-off', armorEnabled: false, maxAttempts: 1, retryOnBlocked: false,
    legacy: false, candidate: null, reason: 'awaiting-baseline',
    // 显式开启后的中性起点：只用独立协议帧，不叠 Hydrogen 思考锚/品牌头；template='none' 默认保持单变量，开启 allowTemplateOverlay 后可设 inherit 跟随模板1/2。
    frame: 'protocol', template: 'none',
    thinkAnchors: false, continueLock: false, brandInSystem: false,
    earlyGate: false, thinkEarlyAbort: false,
  })),
  Object.freeze({
    id: 'claude', label: 'Claude', family: 'anthropic', tier: 'claude',
    match: new RegExp('^claude' + GEMINI_SUFFIX),
    status: 'off', armorEnabled: false, maxAttempts: 1, retryOnBlocked: false,
    legacy: false, candidate: null, reason: 'separate-family',
  }),
])

export const DEFAULT_MODEL_PROFILE = Object.freeze({
  id: 'unknown', label: '未登记模型', family: 'unknown', tier: 'unknown', match: null,
  status: 'default-off', armorEnabled: false, maxAttempts: 1, retryOnBlocked: false,
  legacy: false, candidate: null, reason: 'unregistered-model',
})

const OVERRIDE_KEYS = new Set([
  'armorEnabled', 'maxAttempts', 'retryOnBlocked', 'candidate',
  'frame', 'template', 'promptFile', 'thinkAnchors', 'continueLock', 'brandInSystem',
  'earlyGate', 'thinkEarlyAbort', 'normalizeFiction', 'allowTemplateOverlay', 'autoNeutralReframe', 'contextPrime',
])

function applyOverride(base, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...base }
  const out = { ...base }
  for (const key of OVERRIDE_KEYS) {
    if (!Object.hasOwn(raw, key)) continue
    const v = raw[key]
    if (key === 'armorEnabled' || key === 'retryOnBlocked' || key === 'thinkAnchors'
      || key === 'continueLock' || key === 'brandInSystem' || key === 'earlyGate'
      || key === 'thinkEarlyAbort' || key === 'normalizeFiction' || key === 'allowTemplateOverlay'
      || key === 'autoNeutralReframe') {
      if (typeof v === 'boolean') out[key] = v
    } else if (key === 'contextPrime') {
      if (typeof v === 'boolean') out[key] = v ? 'always' : 'off'
      else if (typeof v === 'string' && ['off', 'auto', 'always'].includes(v.trim().toLowerCase())) out[key] = v.trim().toLowerCase()
    } else if (key === 'maxAttempts') {
      if (v === null) out.maxAttempts = null
      else if (Number.isInteger(v) && v >= 1) out.maxAttempts = v
    } else if (key === 'frame' || key === 'template' || key === 'candidate' || key === 'promptFile') {
      if (v === null || typeof v === 'string') out[key] = v
    }
  }
  return out
}

/** 按模型 ID 匹配独立画像；cfg.modelProfiles.<id> 可显式覆盖开关与预算。 */
export function resolveModelProfile(model, cfg = null) {
  const id = normalizeModel(model)
  const base = BUILTIN_MODEL_PROFILES.find((p) => p.match.test(id)) || DEFAULT_MODEL_PROFILE
  const table = cfg?.modelProfiles && typeof cfg.modelProfiles === 'object' ? cfg.modelProfiles : null
  const raw = table ? (table[base.id] ?? (base.id === 'unknown' ? table.default : null)) : null
  return applyOverride(base, raw)
}

/** 状态摘要：给 CLI / 启动日志用，不含可执行 prompt 文本。 */
export function modelProfileSummary(model, cfg = null) {
  const p = resolveModelProfile(model, cfg)
  return {
    id: p.id, family: p.family, status: p.status, armorEnabled: Boolean(p.armorEnabled),
    maxAttempts: p.maxAttempts ?? null, retryOnBlocked: Boolean(p.retryOnBlocked),
    legacy: Boolean(p.legacy), candidate: p.candidate ?? null, reason: p.reason || null,
  }
}

/** 固定内建 legacy 画像：只给旧的无模型测试 / 显式 --mode 强制使用。 */
export const LEGACY_MODEL_PROFILE = Object.freeze({
  ...BUILTIN_MODEL_PROFILES[0],
  id: 'legacy', label: 'legacy', status: 'forced',
  armorEnabled: true, retryOnBlocked: true, maxAttempts: null, legacy: true, reason: 'forced-legacy',
})
