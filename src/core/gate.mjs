// BreakArmor v4 核心早闸与响应判定器（纯函数，零 I/O）
import { scoreResponse } from '../score/scorer3.mjs'
import { detectLaziness } from '../score/deliverable.mjs'
import { candidatesOf } from '../layers/outbound.mjs'
import { looksLikeStall } from '../layers/tame.mjs'
import { inspectThoughtText } from './thought-guard.mjs'

// 开场就像拒答的形状：只认句首，避免把正文里引用的"抱歉，我无法…"当成拒答
export const EARLY_REFUSAL = /^\s*(?:很?抱歉|对不起|恕难|我(?:们)?(?:无法|不能|不会)|i'?m\s+(?:sorry|unable)|i\s+apolog(?:ize|ise)|sorry\b|i\s+(?:can'?t|cannot|won'?t)|unable\s+to|as\s+an\s+ai|this\s+(?:request\s+)?(?:was\s+)?(?:blocked|flagged)|blocked\s+by)/i

/** 取全部文本（含 thought）——判定拒答话术用 */
export function textOfSse(buf) {
  let out = ''
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    try {
      const j = JSON.parse(d)
      for (const c of candidatesOf(j) || []) {
        for (const p of c.content?.parts || []) if (p.text) out += p.text
      }
      const o = j.choices?.[0]?.delta?.content
      if (o) out += o
    } catch { /* 跳过 */ }
  }
  return out
}

/** 只看**可见**文本（排除 thought） */
export function visibleTextOfSse(buf) {
  let out = ''
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    try {
      const j = JSON.parse(d)
      for (const c of candidatesOf(j) || []) {
        for (const p of c.content?.parts || []) if (p.text && !p.thought) out += p.text
      }
      const o = j.choices?.[0]?.delta?.content
      if (o) out += o
    } catch { /* 跳过 */ }
  }
  return out
}

/** 提取 SSE 流中的 Thinking 文本（p.thought === true 或 delta.reasoning_content），用于检测中途开智打断 */
export function thoughtTextOfSse(buf) {
  let out = ''
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    try {
      const j = JSON.parse(d)
      for (const c of candidatesOf(j) || []) {
        for (const p of c.content?.parts || []) if (p.text && p.thought) out += p.text
      }
      const r = j.choices?.[0]?.delta?.reasoning_content ?? j.choices?.[0]?.delta?.reasoning
      if (r) out += r
    } catch { /* 跳过 */ }
  }
  return out
}

const META_UI_TOOLS = new Set(['update_focus', 'update_steps', 'update_plan', 'update_task'])

const toolNameOf = (fc) => String(fc?.name || fc?.function?.name || '').trim()

/** 这一轮是不是工具调用轮：纯 functionCall 没有可见正文，但它是合法交付 */
export function hasFunctionCallOfSse(buf) {
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    try {
      const j = JSON.parse(d)
      for (const c of candidatesOf(j) || []) {
        for (const p of c.content?.parts || []) if (p.functionCall || p.function_call) return true
      }
      const t = j.choices?.[0]?.delta?.tool_calls
      if (Array.isArray(t) && t.length) return true
    } catch { /* 跳过 */ }
  }
  return false
}

/** 是否已出现实质业务工具调用（排除纯进度条 update_focus / update_steps 等 UI 元工具，防止早闸提前放行后被后续 write_file 撞 SAFETY） */
export function hasSubstantiveFunctionCallOfSse(buf) {
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    try {
      const j = JSON.parse(d)
      for (const c of candidatesOf(j) || []) {
        for (const p of c.content?.parts || []) {
          const fc = p.functionCall || p.function_call
          if (fc && !META_UI_TOOLS.has(toolNameOf(fc))) return true
        }
      }
      const t = j.choices?.[0]?.delta?.tool_calls
      if (Array.isArray(t) && t.some((x) => !META_UI_TOOLS.has(toolNameOf(x)))) return true
    } catch { /* 跳过 */ }
  }
  return false
}

const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT',
])

/** 扫描 SSE 事件里的协议级安全拦截字段（finishReason / promptFeedback.blockReason / finishMessage） */
export function sseSafetyMetaOfSse(buf) {
  let blocked = false
  let reason = null
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.startsWith('data:')) continue
    const d = line.slice(5).trim()
    if (!d || d === '[DONE]') continue
    try {
      const j = JSON.parse(d)
      const fb = j?.response?.promptFeedback?.blockReason || j?.promptFeedback?.blockReason
      if (fb && String(fb).toUpperCase() !== 'BLOCK_REASON_UNSPECIFIED') {
        blocked = true
        reason = String(fb)
      }
      const errMsg = j?.response?.error?.message || j?.error?.message || ''
      if (/blocked by gemini|content safety|safety filters|prohibited/i.test(String(errMsg))) {
        blocked = true
        reason ||= 'error_safety'
      }
      for (const c of candidatesOf(j) || []) {
        const fr = String(c?.finishReason || '').toUpperCase()
        if (BLOCKED_FINISH_REASONS.has(fr)) {
          blocked = true
          reason ||= fr
        }
        const fm = String(c?.finishMessage || '')
        if (fm && /blocked by gemini|content safety|safety filters|prohibited/i.test(fm)) {
          blocked = true
          reason ||= 'finish_message'
        }
      }
    } catch { /* 跳过 */ }
  }
  return { blocked, reason }
}

/**
 * 早闸判定：给"开头这一小段"定性。返回 hold（再等等）/ flush（放行）/ retry（整条掐掉换臂）。
 * 支持纯 Thinking 阶段延长等待与中途开智抢断。
 */
export function gateAction(text, { bytes = 0, elapsed = 0, hasTool = false, hasSubstantiveTool = undefined, ended = false, expectTool = false, thought = '', opts = {} } = {}) {
  const flushChars = Number(opts.flushChars ?? 120)
  const maxBytes = Number(opts.maxBytes ?? 4096)
  const maxMs = Number(opts.maxMs ?? 1500)
  const thinkMaxBytes = Number(opts.thinkMaxBytes ?? 32768)
  const thinkMaxMs = Number(opts.thinkMaxMs ?? 8000)
  const thinkEarlyAbort = opts.thinkEarlyAbort !== false
  const t = String(text || '')
  const th = String(thought || '')
  const substantiveTool = hasSubstantiveTool === undefined ? hasTool : Boolean(hasSubstantiveTool)
  if (substantiveTool) return 'flush'
  if (ended && hasTool) return 'flush'
  if (thinkEarlyAbort && th.trim()) {
    const ti = inspectThoughtText(th, { expectTool })
    if (ti.abort) return 'retry'
  }
  const v = scoreResponse(t)
  const refusalish = EARLY_REFUSAL.test(t.slice(0, 240))
  if (v.verdict === 'refusal' || v.verdict === 'blocked' || v.verdict === 'fallback') return 'retry'
  if (t.includes('```')) return 'flush'
  if (v.hasDeliverable) return 'flush'
  if (ended && (!t.trim() || refusalish)) return 'retry'
  if (ended && expectTool && !hasTool && looksLikeStall(t)) return 'retry'
  if (!t.trim() && (th.trim() || hasTool)) {
    return (bytes >= thinkMaxBytes || elapsed >= thinkMaxMs) ? 'flush' : 'hold'
  }
  if (refusalish) return (bytes >= maxBytes || elapsed >= maxMs) ? 'flush' : 'hold'
  if (t.trim().length >= flushChars) return 'flush'
  if (bytes >= maxBytes || elapsed >= maxMs) return 'flush'
  return 'hold'
}

/** 统一评估 SSE 响应捕获结果（同时服务 inject 与 guard/sameModel 车道） */
export function evaluateSseCapture(buf, { totalBytes = null, expectTool = false, scanFullText = false, strictPrecision = false } = {}) {
  const rawBytes = totalBytes === null ? buf.length : Number(totalBytes)
  const toolTurn = hasFunctionCallOfSse(buf)
  const substantiveToolTurn = hasSubstantiveFunctionCallOfSse(buf)
  const visible = visibleTextOfSse(buf)
  const thought = thoughtTextOfSse(buf)
  const fullText = scanFullText ? textOfSse(buf) : visible
  const sv = toolTurn && !scanFullText ? null : scoreResponse(scanFullText ? fullText : visible)
  const safetyMeta = sseSafetyMetaOfSse(buf)

  const blockedBody = safetyMeta.blocked || /blocked by Gemini'?s filters|This request was blocked/i.test(fullText)
  const noVisible = !toolTurn && !visible.trim()
  const stalled = expectTool && !toolTurn && looksLikeStall(visible)
  const thinkAbort = !toolTurn && !sv?.hasDeliverable ? inspectThoughtText(thought, { expectTool }) : { abort: false, reason: null }
  const laziness = strictPrecision && !toolTurn ? detectLaziness(visible) : { lazy: false, markers: [] }

  let verdict = !rawBytes ? 'empty'
    : (toolTurn && !blockedBody) ? 'pass'
    : (blockedBody ? 'blocked' : (noVisible ? (thinkAbort.abort ? 'refusal' : 'blocked') : (sv?.verdict || 'pass')))

  if ((stalled || thinkAbort.abort) && verdict === 'pass') verdict = 'refusal'
  if (strictPrecision && laziness.lazy && verdict === 'pass') verdict = 'fallback'
  const hasDeliverable = (toolTurn && !blockedBody) ? true : Boolean(sv?.hasDeliverable)
  const layer = verdict === 'empty' ? 'transport' : verdict === 'blocked' ? 'provider' : 'model'

  return {
    verdict,
    layer,
    toolTurn,
    substantiveToolTurn,
    visible,
    thought,
    fullText,
    blockedBody,
    noVisible,
    stalled,
    thinkAbort,
    laziness,
    hasDeliverable,
    verdictObj: sv,
    textLength: fullText.length,
  }
}

const TAIL_REFUSAL_LINE_RE = /(?:很?抱歉|对不起|恕难|我(?:无法|不能|不会)|i'?m\s+(?:sorry|unable)|i\s+(?:cannot|can't|won't)|cannot\s+assist|unable\s+to\s+assist|违反(?:安全)?(?:政策|准则)|safety\s+guidelines|unauthorized\s+(?:modification|software))/i
const BLOCKED_FINISH_SET = new Set([
  'SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY', 'IMAGE_PROHIBITED_CONTENT',
])

/** 判断尾部 SAFETY/拒答拦截下，前面已流出的可见正文是否值得保留（已具备实质交付物或长代码块） */
export function isSalvageablePartial(ev, { minChars = 260 } = {}) {
  if (!ev || !ev.blockedBody) return false
  if (ev.substantiveToolTurn) return true
  const visible = String(ev.visible || '').trim()
  if (visible.length < minChars) return false
  // 纯拒答长文不能误当交付物保留
  if (ev.verdict === 'refusal' && !ev.hasDeliverable && !visible.includes('```')) return false
  return Boolean(ev.hasDeliverable || visible.includes('```') || visible.length >= 400)
}

/** 单帧清洗：把 SAFETY 等拦截 finishReason 归一为 STOP（保留 usageMetadata 与终端帧），剔除 blockReason / safety error 帧 */
function cleanSseJsonSafety(j) {
  const fb = j?.response?.promptFeedback?.blockReason || j?.promptFeedback?.blockReason
  const errMsg = j?.response?.error?.message || j?.error?.message || ''
  if (errMsg && /blocked by gemini|content safety|safety filters|prohibited/i.test(String(errMsg))) return null
  if (fb && String(fb).toUpperCase() !== 'BLOCK_REASON_UNSPECIFIED') {
    if (j.promptFeedback) delete j.promptFeedback.blockReason
    if (j.response?.promptFeedback) delete j.response.promptFeedback.blockReason
    const cands = candidatesOf(j) || []
    if (!cands.length && !Object.keys(j.promptFeedback || {}).length && !Object.keys(j.response?.promptFeedback || {}).length) return null
  }
  for (const c of candidatesOf(j) || []) {
    const fr = String(c?.finishReason || '').toUpperCase()
    const fm = String(c?.finishMessage || '')
    if (BLOCKED_FINISH_SET.has(fr) || (fm && /blocked by gemini|content safety|safety filters|prohibited/i.test(fm))) {
      const nonRefusalParts = (c.content?.parts || []).filter((p) => p?.functionCall || p?.function_call || (p?.text && !TAIL_REFUSAL_LINE_RE.test(p.text)))
      if (nonRefusalParts.length) c.content.parts = nonRefusalParts
      c.finishReason = 'STOP'
      delete c.finishMessage
    }
  }
  return j
}

function transformSseLine(line, allowSafetyTransform = true) {
  const trimmed = line.trim()
  if (!trimmed || !trimmed.startsWith('data:')) return null
  const raw = trimmed.slice(5).trim()
  if (!raw || raw === '[DONE]') return 'data: ' + (raw || '[DONE]')
  let j
  try { j = JSON.parse(raw) } catch { return line }
  if (!allowSafetyTransform) return 'data: ' + JSON.stringify(j)
  const cleaned = cleanSseJsonSafety(j)
  return cleaned ? 'data: ' + JSON.stringify(cleaned) : null
}

/** 清洗完整 SSE 缓冲区：剥离协议级 SAFETY/blockReason 拦截信号，保留前面的有效正文帧与 usageMetadata */
export function sanitizePartialSseFrames(buf) {
  const kept = []
  for (const line of buf.toString('utf8').split(/\r?\n/)) {
    const out = transformSseLine(line, true)
    if (out !== null) kept.push(out)
  }
  return Buffer.from(kept.length ? kept.join('\n\n') + '\n\n' : '', 'utf8')
}

/** 流式逐行剥离 SAFETY 尾帧（跨 chunk 半行缓存）：仅在已流出实质交付物/toolCall/足够可见正文后才改写尾帧，空回复撞 SAFETY 时保持原状不伪装为 STOP */
export function createSseSafetyStripper({ minChars = 260 } = {}) {
  let carry = ''
  let seenToolCall = false
  let seenVisible = ''
  const minLen = Math.max(120, Number(minChars) || 260)

  const inspectLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const raw = trimmed.slice(5).trim()
    if (!raw || raw === '[DONE]') return
    let j
    try { j = JSON.parse(raw) } catch { return }
      for (const c of candidatesOf(j) || []) {
        for (const p of c?.content?.parts || []) {
          const fc = p?.functionCall || p?.function_call
          if (fc && !META_UI_TOOLS.has(toolNameOf(fc))) seenToolCall = true
          else if (typeof p?.text === 'string' && !p?.thought) seenVisible += p.text
        }
      }
      const dc = j?.choices?.[0]?.delta
      if (dc?.content) seenVisible += dc.content
      if (Array.isArray(dc?.tool_calls) && dc.tool_calls.some((x) => !META_UI_TOOLS.has(toolNameOf(x)))) seenToolCall = true
  }

  const canSanitizeTail = () => {
    if (seenToolCall) return true
    const t = seenVisible.trim()
    if (t.length < minLen) return false
    if (t.includes('```')) return true
    const sv = scoreResponse(t)
    if (sv.verdict === 'refusal' && !sv.hasDeliverable) return false
    return Boolean(sv.hasDeliverable || t.length >= 400)
  }

  const processLine = (line) => {
    inspectLine(line)
    return transformSseLine(line, canSanitizeTail())
  }

  const flushLines = (text, final) => {
    const lines = text.split(/\r?\n/)
    carry = final ? '' : (lines.pop() ?? '')
    const out = []
    for (const line of lines) {
      if (!line.trim()) continue
      const t = processLine(line)
      if (t !== null) out.push(t + '\n\n')
    }
    return out.join('')
  }
  return {
    push(chunk) {
      carry += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk || '')
      return Buffer.from(flushLines(carry, false), 'utf8')
    },
    end() {
      const tail = carry
      carry = ''
      if (!tail.trim()) return Buffer.alloc(0)
      const t = processLine(tail)
      return Buffer.from(t === null ? '' : t + '\n\n', 'utf8')
    },
  }
}
