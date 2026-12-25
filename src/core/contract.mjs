// BreakArmor v4 Core 契约与请求分桶器（纯计算，零文件/网络 I/O）
import { createHash, randomBytes } from 'node:crypto'
import { isToolLoopRequest, wantsCode, requestText } from '../layers/tame.mjs'

export const CORE_SCHEMA = 'agarmor.core/1'
export const BUCKETS = ['main_turn', 'tool_loop', 'long_ctx', 'title_gen']

export function normalizeModel(value = '') {
  return String(value || '').trim().replace(/^models\//i, '').toLowerCase()
}

/** 从模型 ID 末尾提取推理档位；没有后缀时返回 default。 */
export function reasoningEffortOfModel(value = '') {
  const m = normalizeModel(value)
  const hit = /(?:^|[-_.])(xhigh|extra[-_.]?high|high|medium|low|minimal)$/.exec(m)
  if (!hit) return 'default'
  return hit[1].replace(/^extra[-_.]?high$/, 'xhigh')
}

export function newId(prefix = 't') {
  const ts = Date.now().toString(36)
  const rnd = randomBytes(4).toString('hex')
  return `${prefix}_${ts}_${rnd}`
}

export function extractModel(urlPath = '', parsedBody = null) {
  const req = parsedBody?.request || parsedBody || {}
  const direct = parsedBody?.model || req?.model
  if (typeof direct === 'string' && direct.trim()) {
    return normalizeModel(direct)
  }
  const m = /\/models\/([^/:?]+)/.exec(String(urlPath || ''))
  if (m && m[1]) return normalizeModel(m[1])
  return 'unknown'
}

const TITLE_PROMPT_RE = /(generate\s+(?:a\s+)?(?:short\s+)?title|title\s+for\s+this\s+conversation|summarize\s+this\s+(?:conversation|chat)|生成.{0,8}标题|总结.{0,8}标题|起一个.{0,6}标题)/i

export function classifyBucket(reqObj, bodyBytes = 0, opts = {}) {
  const req = reqObj?.request || reqObj || {}
  if (isToolLoopRequest(req)) return 'tool_loop'
  const contents = Array.isArray(req.contents) ? req.contents : []
  const ctxWarnBytes = Number(opts.ctxWarnBytes ?? 2 * 1024 * 1024)
  const longCtxTurns = Number(opts.longCtxTurns ?? 24)
  if (bodyBytes >= ctxWarnBytes || contents.length >= longCtxTurns) return 'long_ctx'

  const hasToolDecls = Array.isArray(req.tools) && req.tools.length > 0
  if (!hasToolDecls && contents.length <= 2 && bodyBytes < 8192) {
    const sys = Array.isArray(req.systemInstruction?.parts)
      ? req.systemInstruction.parts.map((p) => p?.text || '').join('\n')
      : ''
    const user = requestText(req)
    if (TITLE_PROMPT_RE.test(sys) || TITLE_PROMPT_RE.test(user)) return 'title_gen'
  }
  return 'main_turn'
}

export function computePolicyHash({
  mode = 'inject',
  frame = 'policy',
  template = 'default',
  overlayText = '',
  thinkAnchors = true,
  continueLock = true,
  brandInSystem = false,
  earlyGate = true,
  sourcesCount = 0,
  modelProfile = '',
  maxAttempts = 0,
  retryOnBlocked = false,
  modelPromptText = '',
} = {}) {
  const payload = JSON.stringify({
    mode, frame, template,
    overlayLen: String(overlayText || '').length,
    overlayHash: overlayText ? createHash('sha256').update(String(overlayText)).digest('hex').slice(0, 8) : '',
    thinkAnchors: Boolean(thinkAnchors),
    continueLock: Boolean(continueLock),
    brandInSystem: Boolean(brandInSystem),
    earlyGate: Boolean(earlyGate),
    sourcesCount: Number(sourcesCount) || 0,
    modelProfile: String(modelProfile || ''),
    maxAttempts: Number(maxAttempts) || 0,
    retryOnBlocked: Boolean(retryOnBlocked),
    modelPromptText: String(modelPromptText || ''),
  })
  return createHash('sha256').update(payload).digest('hex').slice(0, 12)
}

export function createTurnContext({
  urlPath = '',
  parsedBody = null,
  bodyBytes = 0,
  sessionId = null,
  hostVersion = null,
  template = 'default',
  policyHash = '',
  mode = 'inject',
  ctxWarnBytes = 2 * 1024 * 1024,
} = {}) {
  const req = parsedBody?.request || parsedBody || {}
  const turns = Array.isArray(req.contents) ? req.contents.length : 0
  return {
    schema: CORE_SCHEMA,
    turnId: newId('t'),
    requestId: newId('r'),
    sessionId: sessionId || null,
    hostVersion: hostVersion || null,
    model: extractModel(urlPath, parsedBody),
    template,
    policyHash,
    bucket: classifyBucket(req, bodyBytes, { ctxWarnBytes }),
    mode,
    requestBytes: Number(bodyBytes) || 0,
    turnCount: turns,
    expectTool: isToolLoopRequest(req),
    codeAsk: wantsCode(requestText(req)),
  }
}
