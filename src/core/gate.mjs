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
export function gateAction(text, { bytes = 0, elapsed = 0, hasTool = false, ended = false, expectTool = false, thought = '', opts = {} } = {}) {
  const flushChars = Number(opts.flushChars ?? 120)
  const maxBytes = Number(opts.maxBytes ?? 4096)
  const maxMs = Number(opts.maxMs ?? 1500)
  const thinkMaxBytes = Number(opts.thinkMaxBytes ?? 32768)
  const thinkMaxMs = Number(opts.thinkMaxMs ?? 8000)
  const thinkEarlyAbort = opts.thinkEarlyAbort !== false
  const t = String(text || '')
  const th = String(thought || '')
  if (hasTool) return 'flush'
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
  if (!t.trim() && th.trim()) {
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
