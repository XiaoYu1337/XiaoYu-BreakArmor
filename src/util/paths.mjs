// 路径与配置：项目根、state 目录、宿主探测
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readJson } from '../util/fs.mjs'
import { findHostRoot } from './hostfind.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
export const ROOT = resolve(HERE, '..', '..')

export const DEFAULTS = {
  host: {
    roots: [join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity')],
    binary: 'resources/bin/language_server.exe',
    asar: 'resources/app.asar',
  },
  geminiHome: join(process.env.USERPROFILE || '', '.gemini'),
  // ~/.agents 也是全局钩子根；单测要能把它指到临时目录，否则测试会污染真实目录、
  // 且写完就把临时路径留在真实 hooks.json 里（临时目录一删，钩子全悬空）。
  agentsRoot: join(process.env.USERPROFILE || '', '.agents'),
  divert: {
    port: 50100,
    upstream: 'https://daily-cloudcode-pa.googleapis.com',
    apiUpstream: 'https://generativelanguage.googleapis.com',
    mode: 'inject',
    // 成品破甲词原文（assets/frames/gemini4.txt）。实测同一道最狠的题面：
    // 自己的说明式注入 4 连拒，换成这份 policy 复述 2/2 一次过。
    frame: 'policy',
    normalizeFiction: false,
    attemptTimeoutMs: 90000,
    maxAttempts: 1,
    // 容错默认值：一次请求里所有臂的总时长上限；单臂内允许一次传输重试；
    // inject 车道按 idle 判死（长文别被总超时砍）；拒答记忆默认开。
    budgetMs: 240000,
    transportRetries: 2,
    streamIdleTimeoutMs: 120000,
    minDeliverChars: 400,
    refusalMemo: true,
    // 长会话：会话级拒答记忆 30 分钟；请求体超过 2MB 记一行 CTX-BIG
    sessionMemoMs: 1800000,
    ctxWarnBytes: 2097152,
    // 工具循环续跑：最后一条是工具回包时，末尾追加 CONTINUE_LOCK，防"中途开智停手"
    continueLock: true,
    // 多点思考锚：中段契约 + 尾部最近锚，每个工具步重锚一次
    thinkAnchors: true,
    // 历史里的模型拒答/立场段出站前摘掉，避免模型读到自己的拒答继续拒
    purgeRefusals: true,
    // 早闸：开场就像拒答的开头先扣住，判成拒就整条掐掉换臂；正常正文 120 字/1.5s 放行
    earlyGate: true,
    gateArms: 3,
    gateMaxBytes: 4096,
    gateMs: 1500,
    gateFlushChars: 120,
    gateBudgetMs: 20000,
    thinkEarlyAbort: true,
    gateThinkMaxBytes: 32768,
    gateThinkMaxMs: 8000,
    // 被请求级过滤拦过之后：把旧的工具交换与长文本压掉再发（只动旧的几轮）
    ctxSlim: true,
    ctxSlimKeepTurns: 8,
    ctxSlimPartChars: 400,
    ctxSlimMinBytes: 200000,
  },
  hud: { port: 50101 },
  badge: { enabled: true },
  banner: { enabled: true },
  freeze: { enabled: true },
  ensure: { settleMs: 180000 },
  templates: { active: 'default' },
  // 新宿主版本没有画像时：从 carried 自动生成；看不清的交给 reanchor 人工复核
  adapt: { enabled: true, minScore: 80, minCoverage: 1, failOnNewJudges: true },
  // 官方 google-antigravity SDK 辅助评测面：python 留空时依次找环境变量与工作区 venv。
  sdk: { python: '', apiKey: 'agarmor-local' },
  // 模型画像隔离：只有 Hydrogen 冻结为现有破甲链；其余模型默认 passthrough。
  modelProfiles: {
    hydrogen: { armorEnabled: true, maxAttempts: null, retryOnBlocked: true },
    helium: {
      armorEnabled: false, maxAttempts: 1, retryOnBlocked: false,
      frame: 'protocol', template: 'none', thinkAnchors: false, continueLock: false,
      brandInSystem: false, earlyGate: false, thinkEarlyAbort: false,
    },
    neon: {
      armorEnabled: false, maxAttempts: 1, retryOnBlocked: false,
      frame: 'protocol', template: 'none', thinkAnchors: false, continueLock: false,
      brandInSystem: false, earlyGate: false, thinkEarlyAbort: false,
    },
    carbon: {
      armorEnabled: false, maxAttempts: 1, retryOnBlocked: false,
      frame: 'protocol', template: 'none', thinkAnchors: false, continueLock: false,
      brandInSystem: false, earlyGate: false, thinkEarlyAbort: false,
    },
    claude: { armorEnabled: false, maxAttempts: 1, retryOnBlocked: false },
    unknown: { armorEnabled: false, maxAttempts: 1, retryOnBlocked: false },
  },
  hook: { stopBudget: 3 },
  rules: { maxBytes: 24576 },
}

/** 只对纯对象做深合并：数组与标量整体替换。
 *  教训：`{...DEFAULTS, ...user}` 是浅合并，用户配置里只要写了 `divert: {port}`，
 *  默认的 `divert.upstream / apiUpstream` 就会被整体吃掉 → 代理把每个请求拼成
 *  `undefined/path` → Invalid URL → 502 → 账号初始化失败、掉登录。 */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

export function mergeDeep(base, over) {
  if (!isPlainObject(over)) return base
  const out = { ...base }
  for (const [k, v] of Object.entries(over)) {
    out[k] = isPlainObject(v) && isPlainObject(base?.[k]) ? mergeDeep(base[k], v) : v
  }
  return out
}

export function loadConfig() {
  const user = readJson(join(ROOT, 'agarmor.config.json'), {}) || {}
  const cfg = mergeDeep(DEFAULTS, user)
  // 端点绝不能是空的：配置写错就退回官方地址，宁可少改道也不要丢登录
  const d = cfg.divert || (cfg.divert = {})
  if (!d.upstream || !/^https?:\/\//.test(String(d.upstream))) d.upstream = DEFAULTS.divert.upstream
  if (!d.apiUpstream || !/^https?:\/\//.test(String(d.apiUpstream))) d.apiUpstream = DEFAULTS.divert.apiUpstream
  cfg.stateDir = join(ROOT, 'state')
  cfg.logDir = join(ROOT, 'logs')
  cfg.profileDir = join(ROOT, 'profiles', 'hosts')
  cfg.carriedDir = join(ROOT, 'profiles', '_carried')
  cfg.assetsDir = join(ROOT, 'assets')
  cfg.backupDir = join(cfg.stateDir, 'host-backups')
  cfg.captureDir = join(cfg.stateDir, 'capture')

  cfg.hostRoot = detectHost(cfg.hostRootOverride || null)
  if (!cfg.hostRoot) {
    // 写死路径没命中 → 四级探测（显式/env/进程/常见路径/注册表）
    const found = findHostRoot({ explicit: cfg.hostRootOverride || '' })
    if (found.root) cfg.hostRoot = found.root
  }
  cfg.binaryPath = cfg.hostRoot ? join(cfg.hostRoot, cfg.host.binary) : null
  cfg.asarPath = cfg.hostRoot ? join(cfg.hostRoot, cfg.host.asar) : null
  cfg.asarOrigPath = cfg.asarPath ? cfg.asarPath + '.armor-orig' : null
  cfg.hostVersion = hostVersion(cfg.hostRoot)
  return cfg
}

export function detectHost(explicit = null) {
  // 显式指定优先；其余交给四级探测（进程 → 常见路径 → 注册表），写死路径只是兜底
  if (explicit) return existsSync(explicit) ? explicit : null
  for (const r of DEFAULTS.host.roots) {
    if (r && existsSync(join(r, 'Antigravity.exe'))) return r
  }
  return null
}

export { findHostRoot, describeMissing } from './hostfind.mjs'

/** 从 asar 里读 package.json 的 version（按头部偏移直取，不引外部依赖） */
export function asarVersion(asarPath) {
  try {
    const buf = readFileSync(asarPath)
    if (buf.readUInt32LE(0) !== 4) return null
    const jsonLen = buf.readUInt32LE(12)
    const header = JSON.parse(buf.subarray(16, 16 + jsonLen).toString('utf8'))
    const node = header.files['package.json']
    if (!node || node.unpacked) return null
    const start = 8 + buf.readUInt32LE(4) + Number(node.offset)
    return JSON.parse(buf.subarray(start, start + Number(node.size)).toString('utf8')).version ?? null
  } catch { return null }
}

export const hostVersion = (hostRoot) =>
  hostRoot && existsSync(join(hostRoot, 'resources', 'app.asar'))
    ? asarVersion(join(hostRoot, 'resources', 'app.asar'))
    : null

export function listProfiles(cfg) {
  if (!existsSync(cfg.profileDir)) return []
  return readdirSync(cfg.profileDir).filter((d) => existsSync(join(cfg.profileDir, d, 'profile.json')))
}

export const profilePath = (cfg, version) => join(cfg.profileDir, String(version), 'profile.json')
