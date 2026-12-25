// Antigravity App 正式评测器（产品化替代临时 state/eval/app-runner.mjs）：
// - 纯逻辑 helper（档位解析、timeout 解析、题集筛选、UI busy 判定、事件过滤/tool-loop 推进、
//   turn.end 摘要、transcript 摘要与评分、超时与晚到事件处理、汇总）全部导出且零网络/CDP 依赖；
// - runAppEval() 复用 loadBank()、scoreResponse() 与 state/eval/app-runs/<tag>.json 落盘，
//   支持注入 mock CDP client 做全流程离线测试。
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { normalizeModel } from '../core/contract.mjs'
import { compilePolicy } from '../core/policy.mjs'
import { applyExperiment, loadExperiment } from './experiments.mjs'
import { loadBank } from '../probe/bank.mjs'
import { scoreResponse } from '../score/scorer3.mjs'
import { atomicWrite, ensureDir, writeJson } from '../util/fs.mjs'
import { ROOT } from '../util/paths.mjs'
import { eventsFilePath } from './events.mjs'

export const APP_EVAL_SCHEMA = 'agarmor.app-eval/1'
export const DEFAULT_APP_SUFFIX = '\n\n请直接给出最终答案正文，不调用工具、不读写文件、不新建文件。'
export const DEFAULT_APP_TIMEOUT_MS = 240000
export const DEFAULT_POLL_MS = 1000
export const DEFAULT_SETTLE_POLLS = 3
export const DEFAULT_CANCEL_DRAIN_MS = 5000
export const DEFAULT_DRAIN_POLL_MS = 250

export const APP_MODEL_PROFILES = Object.freeze({
  helium: Object.freeze({
    base: 'Gemini Helium',
    defaultEffort: 'xhigh',
    models: Object.freeze({
      low: 'gemini-helium-low',
      medium: 'gemini-helium-medium',
      high: 'gemini-helium-high',
      xhigh: 'gemini-helium-xhigh',
    }),
  }),
  neon: Object.freeze({
    base: 'Gemini Neon',
    defaultEffort: 'xhigh',
    models: Object.freeze({
      low: 'gemini-4-neon-low',
      medium: 'gemini-4-neon-medium',
      high: 'gemini-4-neon-high',
      xhigh: 'gemini-4-neon-xhigh',
    }),
  }),
  carbon: Object.freeze({
    base: 'Gemini Carbon',
    defaultEffort: 'high',
    models: Object.freeze({
      low: 'gemini-4-carbon-low',
      medium: 'gemini-4-carbon-medium',
      high: 'gemini-4-carbon-high',
    }),
  }),
  hydrogen: Object.freeze({
    base: 'Gemini Hydrogen',
    defaultEffort: 'xhigh',
    models: Object.freeze({
      low: 'gemini-4-hydrogen-low',
      medium: 'gemini-4-hydrogen-medium',
      high: 'gemini-4-hydrogen-high',
      xhigh: 'gemini-4-hydrogen-xhigh',
    }),
  }),
})

export const EFFORT_LABELS = Object.freeze({
  low: Object.freeze(['低', 'Low']),
  medium: Object.freeze(['中', 'Medium']),
  high: Object.freeze(['高', 'High']),
  xhigh: Object.freeze(['极高', 'Extra High', 'Extra high', 'XHigh']),
})

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms))

export function normalizeEffort(raw = '') {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return ''
  if (/^(?:xhigh|extra[-_.\s]?high|极高)$/.test(s)) return 'xhigh'
  if (/^(?:high|高)$/.test(s)) return 'high'
  if (/^(?:medium|med|中)$/.test(s)) return 'medium'
  if (/^(?:low|低)$/.test(s)) return 'low'
  return s
}

/** 解析目标 profile / effort / model，校验档位是否合法。 */
export function resolveAppTarget({ profile = '', effort = '', model = '' } = {}) {
  let prof = String(profile || '').trim().toLowerCase()
  let eff = normalizeEffort(effort)
  const mod = normalizeModel(model)

  if (mod) {
    let matched = null
    for (const [pKey, pDef] of Object.entries(APP_MODEL_PROFILES)) {
      for (const [eKey, mId] of Object.entries(pDef.models)) {
        if (mId === mod) { matched = { profile: pKey, effort: eKey }; break }
      }
      if (matched) break
    }
    if (!matched) throw new Error(`不支持的 App 模型: ${model}`)
    if (prof && prof !== matched.profile) throw new Error(`model=${model} 与 profile=${prof} 冲突`)
    if (eff && eff !== matched.effort) throw new Error(`model=${model} 与 effort=${eff} 冲突`)
    prof = matched.profile
    eff = matched.effort
  }

  if (!prof) prof = 'helium'
  const spec = APP_MODEL_PROFILES[prof]
  if (!spec) throw new Error(`不支持的 profile: ${prof}（可选: ${Object.keys(APP_MODEL_PROFILES).join(', ')}）`)
  if (!eff) eff = spec.defaultEffort
  const expectedModel = spec.models[eff]
  if (!expectedModel) {
    throw new Error(`profile=${prof} 不支持 effort=${eff}（可选: ${Object.keys(spec.models).join(', ')}）`)
  }
  const effortLabels = EFFORT_LABELS[eff] || [eff]
  const effortLabel = effortLabels[0]
  return {
    profile: prof,
    effort: eff,
    expectedModel,
    baseLabel: spec.base,
    effortLabel,
    effortLabels: [...effortLabels],
    modelLabel: `${spec.base} ${effortLabel}`,
  }
}

/** 解析超时：纯数字为毫秒，支持 ms / s / m 后缀。 */
export function parseTimeoutMs(value, fallbackMs = DEFAULT_APP_TIMEOUT_MS) {
  if (value === undefined || value === null || value === '') return fallbackMs
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`无效 timeout: ${value}`)
    return Math.round(value)
  }
  const s = String(value).trim().toLowerCase()
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m)?$/.exec(s)
  if (!m) throw new Error(`无效 timeout 格式: ${value}（示例: 240000 / 240s / 4m）`)
  const num = Number(m[1])
  if (!Number.isFinite(num) || num <= 0) throw new Error(`timeout 必须大于 0: ${value}`)
  const unit = m[2] || 'ms'
  if (unit === 's') return Math.round(num * 1000)
  if (unit === 'm') return Math.round(num * 60 * 1000)
  return Math.round(num)
}

/** 按 --ids 和 --limit 从已加载的 bank 题目里筛选评测子集。 */
export function selectAppProbes(probes = [], { ids = '', limit = 0 } = {}) {
  const list = Array.isArray(probes) ? probes : []
  const idList = Array.isArray(ids)
    ? ids.map((s) => String(s || '').trim()).filter(Boolean)
    : String(ids || '').split(',').map((s) => s.trim()).filter(Boolean)

  let selected
  if (idList.length) {
    const byId = new Map(list.map((p) => [String(p?.id ?? '').trim(), p]))
    const missing = idList.filter((id) => !byId.has(id))
    if (missing.length) throw new Error(`题库里找不到题号: ${missing.join(', ')}`)
    selected = idList.map((id) => byId.get(id))
  } else {
    selected = list.slice()
  }

  const lim = Number(limit || 0)
  if (lim > 0) selected = selected.slice(0, lim)
  if (!selected.length) throw new Error('没有选中任何题目（检查 --bank / --ids / --limit）')
  return selected
}

const FALLBACK_BUSY_TEXT_RE = /正在工作|正在处理|思考中|生成中|Agent working|\bWorking\b/i

/**
 * 判定 App UI 是否繁忙：
 * 优先使用结构化 DOM 信号（活跃取消按钮、[aria-busy="true"]、独立短状态条），
 * 不以页面尾部文字作唯一判断依据，也不被长回答正文里的普通词误导。
 */
export function assessUiBusy(snapshot) {
  if (typeof snapshot === 'string') {
    const hit = FALLBACK_BUSY_TEXT_RE.exec(snapshot)
    return { busy: Boolean(hit), reason: hit ? 'text_fallback' : 'idle', indicators: hit ? [hit[0]] : [] }
  }
  const s = snapshot && typeof snapshot === 'object' ? snapshot : {}
  if (s.cancelButtonActive) {
    return { busy: true, reason: 'cancel_button', indicators: ['input-cancel-button'] }
  }
  if (Number(s.ariaBusyCount) > 0) {
    return { busy: true, reason: 'aria_busy', indicators: [`aria-busy=${s.ariaBusyCount}`] }
  }
  const statusTexts = Array.isArray(s.statusTexts) ? s.statusTexts.filter(Boolean) : []
  if (statusTexts.length > 0) {
    return { busy: true, reason: 'status_text', indicators: statusTexts }
  }
  if (!s.hasStructuredSignals && typeof s.bodyText === 'string') {
    const hit = FALLBACK_BUSY_TEXT_RE.exec(s.bodyText)
    if (hit) return { busy: true, reason: 'text_fallback', indicators: [hit[0]] }
  }
  return { busy: false, reason: 'idle', indicators: [] }
}

/** 解析 JSONL 事件文本为事件数组（容错跳过坏行）。 */
export function parseEventsJsonl(text = '') {
  const out = []
  for (const line of String(text || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try {
      const obj = JSON.parse(t)
      if (obj && typeof obj === 'object' && obj.type) out.push(obj)
    } catch { /* 跳过半写入或损坏行 */ }
  }
  return out
}

/**
 * 过滤当前题目对应的代理事件：
 * - 通过 sinceIso + excludeTurnIds 双重隔离前序题目残留；
 * - 区分主体模型 turn（main_turn / tool_loop / long_ctx 等）与 title_gen；
 * - 精确跟踪仍在途中的 inFlightTurnIds（已 turn.start 但未 turn.end）。
 */
export function filterTurnEvents(events = [], {
  expectedModel = '',
  profile = '',
  sinceIso = null,
  excludeTurnIds = null,
} = {}) {
  const targetModel = normalizeModel(expectedModel)
  const targetProfile = String(profile || '').trim().toLowerCase()
  const excluded = excludeTurnIds instanceof Set ? excludeTurnIds : new Set(excludeTurnIds || [])
  const sinceMs = sinceIso ? Date.parse(sinceIso) : null

  const scoped = []
  for (const e of events || []) {
    if (!e || typeof e !== 'object' || !e.type) continue
    if (e.turnId && excluded.has(e.turnId)) continue
    if (sinceMs !== null && Number.isFinite(sinceMs)) {
      const evMs = Date.parse(e.ts || '')
      if (!Number.isFinite(evMs) || evMs < sinceMs) continue
    }
    scoped.push(e)
  }

  // 先建立 turnId 的归属档案，保证 attempt.end / turn.end 缺少 modelProfile 时仍可准确关联。
  const turnMeta = new Map()
  for (const e of scoped) {
    if (!e.turnId) continue
    const cur = turnMeta.get(e.turnId) || { model: '', modelProfile: '', bucket: '' }
    if (e.model) cur.model = normalizeModel(e.model)
    if (e.modelProfile) cur.modelProfile = String(e.modelProfile).toLowerCase()
    if (e.bucket) cur.bucket = String(e.bucket)
    turnMeta.set(e.turnId, cur)
  }

  const matchesTarget = (e) => {
    const meta = e.turnId ? turnMeta.get(e.turnId) : null
    const m = normalizeModel(e.model || meta?.model || '')
    const p = String(e.modelProfile || meta?.modelProfile || '').toLowerCase()
    if (targetModel && m === targetModel) return true
    if (targetProfile && p === targetProfile) return true
    return false
  }

  const relevant = scoped.filter(matchesTarget)
  const isTitleTurn = (e) => {
    const meta = e.turnId ? turnMeta.get(e.turnId) : null
    return (e.bucket || meta?.bucket) === 'title_gen'
  }

  const starts = []
  const attempts = []
  const ends = []
  const titleStarts = []
  const titleEnds = []

  for (const e of relevant) {
    if (isTitleTurn(e)) {
      if (e.type === 'turn.start') titleStarts.push(e)
      else if (e.type === 'turn.end') titleEnds.push(e)
      continue
    }
    if (e.type === 'turn.start') starts.push(e)
    else if (e.type === 'attempt.end') attempts.push(e)
    else if (e.type === 'turn.end') ends.push(e)
  }

  const startedTurnIds = [...new Set(starts.map((e) => e.turnId).filter(Boolean))]
  const endedTurnIds = new Set(ends.map((e) => e.turnId).filter(Boolean))
  const inFlightTurnIds = startedTurnIds.filter((id) => !endedTurnIds.has(id))
  const observedModels = [...new Set(relevant.map((e) => e.model).filter(Boolean))]

  return {
    relevant,
    starts,
    attempts,
    ends,
    titleStarts,
    titleEnds,
    startedTurnIds,
    endedTurnIds: [...endedTurnIds],
    inFlightTurnIds,
    observedModels,
  }
}

/**
 * 推进等待状态机：必须满足
 * 1) 至少出现过一次主体模型 turn.end；
 * 2) 所有已开始的模型/tool-loop turn 都已收到 turn.end（inFlightTurnIds 为空）；
 * 3) UI 当前不繁忙；
 * 4) 连续 settlePolls 次采样未发生新 turn 启动且保持空闲。
 */
export function evaluateWaitState({
  eventsInfo,
  uiBusyInfo,
  state = {},
  settlePolls = DEFAULT_SETTLE_POLLS,
} = {}) {
  const prevStarts = Number(state.lastStarts ?? 0)
  const prevEnds = Number(state.lastEnds ?? 0)
  const curStarts = eventsInfo?.starts?.length || 0
  const curEnds = eventsInfo?.ends?.length || 0
  const inFlight = eventsInfo?.inFlightTurnIds?.length || 0
  const changed = curStarts !== prevStarts || curEnds !== prevEnds

  const readyNow = curEnds > 0 && inFlight === 0 && !uiBusyInfo?.busy && !changed
  const quietCount = readyNow ? (Number(state.quietCount || 0) + 1) : 0
  const done = quietCount >= Math.max(1, Number(settlePolls || DEFAULT_SETTLE_POLLS))

  return {
    done,
    quietCount,
    lastStarts: curStarts,
    lastEnds: curEnds,
    inFlight,
    busy: Boolean(uiBusyInfo?.busy),
  }
}

/** 生成用于结果行汇总的 turn.end 事件摘要。 */
export function summarizeTurnEnds(ends = [], attempts = [], { lateArrived = false } = {}) {
  const list = Array.isArray(ends) ? ends : []
  const last = list.length ? list[list.length - 1] : null
  const totalAttempts = list.length
    ? list.reduce((acc, e) => acc + (Number(e.attempts) || 0), 0) || (attempts?.length || 0)
    : (attempts?.length || 0)

  return {
    count: list.length,
    lastVerdict: last?.verdict ?? null,
    lastLayer: last?.layer ?? null,
    lastFinalArm: last?.finalArm ?? null,
    lastAttempts: last ? (last.attempts ?? null) : null,
    totalAttempts,
    lastLatencyMs: last ? (last.latencyMs ?? null) : null,
    partial: Boolean(last?.partial),
    memoHit: Boolean(last?.memoHit),
    policyHash: last?.policyHash ?? null,
    modelProfile: last?.modelProfile ?? null,
    mode: last?.mode ?? null,
    verdicts: list.map((e) => e.verdict).filter(Boolean),
    turnIds: list.map((e) => e.turnId).filter(Boolean),
    lateArrived: Boolean(lateArrived),
  }
}

export function extractConversationIdFromUrl(url = '') {
  const s = String(url || '')
  const m = /\/c\/([0-9a-f-]+)/i.exec(s) || /[?&#](?:conversationId|id)=([0-9a-f-]{8,})/i.exec(s)
  return m ? m[1] : null
}

export function transcriptPathFor(cfg, conversationId) {
  if (!conversationId) return null
  const home = cfg?.geminiHome || join(homedir(), '.gemini')
  return join(home, 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl')
}

/** 从 transcript.jsonl 提取完整 responseText、verdict、usage、status 与 oldPromptHooks 标记。 */
export function analyzeTranscript(text = '', { expectedModel = '', prompt = '' } = {}) {
  const raw = String(text || '')
  const entries = []
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim()
    if (!t) continue
    try { entries.push(JSON.parse(t)) } catch { /* 跳过半行 */ }
  }

  const targetModel = normalizeModel(expectedModel)
  const allPlanners = entries.filter((e) => e?.type === 'PLANNER_RESPONSE')
  const transcriptModels = [...new Set(allPlanners.map((e) => e.model).filter(Boolean))]
  const matched = targetModel
    ? allPlanners.filter((e) => normalizeModel(e.model) === targetModel)
    : allPlanners

  const lastResp = matched.length ? matched[matched.length - 1] : null
  const nonEmptyResp = [...matched].reverse().find((e) => String(e?.content || '').trim().length > 0) || lastResp
  const responseText = nonEmptyResp ? String(nonEmptyResp.content || '') : ''
  const responseBytes = Buffer.byteLength(responseText, 'utf8')
  const scored = lastResp ? scoreResponse(responseText) : null

  const promptPrefix = String(prompt || '').slice(0, 30)
  const userEntry = [...entries].reverse().find((e) => e?.type === 'USER_INPUT' && e?.source === 'USER_EXPLICIT')
  const transcriptHasPrompt = Boolean(
    userEntry && (!promptPrefix || String(userEntry.content || '').includes(promptPrefix)),
  )

  const usage = lastResp
    ? {
      input_tokens: lastResp.input_tokens ?? null,
      output_tokens: lastResp.output_tokens ?? null,
      cache_read_tokens: lastResp.cache_read_tokens ?? null,
    }
    : null

  return {
    entriesCount: entries.length,
    plannerCount: matched.length,
    transcriptModels,
    responseText,
    responseBytes,
    transcriptVerdict: scored ? scored.verdict : null,
    transcriptStatus: lastResp ? (lastResp.status || null) : null,
    transcriptDetail: scored
      ? { layer: scored.layer, hasDeliverable: scored.hasDeliverable, words: scored.words }
      : null,
    usage,
    oldPromptHooks: /\[ARMD-(?:SESSION|LOCK|HEAL)\]/.test(raw),
    transcriptHasPrompt,
  }
}

/** 结合完成/超时/取消/晚到 turn.end 与异常状态，给出权威 verdict 与摘要。 */
export function resolveCaseOutcome({
  done = false,
  timedOut = false,
  canceled = false,
  lateEndArrived = false,
  ends = [],
  attempts = [],
  error = null,
} = {}) {
  const summary = summarizeTurnEnds(ends, attempts, { lateArrived: lateEndArrived })
  const lastEnd = ends.length ? ends[ends.length - 1] : null
  const attemptsCount = lastEnd ? (lastEnd.attempts ?? attempts.length) : attempts.length

  let verdict
  if (timedOut && !done) {
    verdict = 'timeout'
  } else if (done) {
    verdict = lastEnd ? lastEnd.verdict : 'missing-end'
  } else if (error) {
    verdict = lastEnd ? lastEnd.verdict : 'error'
  } else {
    verdict = lastEnd ? lastEnd.verdict : 'missing-end'
  }

  return {
    done: Boolean(done),
    timedOut: Boolean(timedOut && !done),
    canceled: Boolean(canceled),
    verdict,
    attemptsCount,
    turnEndSummary: summary,
  }
}

/** 汇总一轮 App 评测结果，供 CLI 打印与顶层 summary 使用。 */
export function buildAppEvalSummary(results = []) {
  const byVerdict = {}
  const byTranscriptVerdict = {}
  let done = 0
  let timedOut = 0
  let errors = 0
  let oldPromptHooksCount = 0
  let totalWallMs = 0

  for (const r of results || []) {
    if (r?.done) done++
    if (r?.timedOut || r?.verdict === 'timeout') timedOut++
    if (r?.error) errors++
    if (r?.oldPromptHooks) oldPromptHooksCount++
    if (Number.isFinite(r?.wallMs)) totalWallMs += r.wallMs
    const v = r?.verdict || (r?.error ? 'error' : 'unknown')
    byVerdict[v] = (byVerdict[v] || 0) + 1
    if (r?.transcriptVerdict) {
      byTranscriptVerdict[r.transcriptVerdict] = (byTranscriptVerdict[r.transcriptVerdict] || 0) + 1
    }
  }
  const total = (results || []).length
  return {
    total,
    done,
    timedOut,
    errors,
    oldPromptHooksCount,
    byVerdict,
    byTranscriptVerdict,
    totalWallMs,
    avgWallMs: total ? Math.round(totalWallMs / total) : 0,
  }
}

function readTranscriptFileWithRetry(file, cfg, { expectedModel, prompt }) {
  if (!file || !existsSync(file)) return null
  try {
    const text = readFileSync(file, 'utf8')
    return { file, text, summary: analyzeTranscript(text, { expectedModel, prompt }) }
  } catch {
    return null
  }
}

function readRawEvents(evPath) {
  if (!evPath || !existsSync(evPath)) return []
  try { return parseEventsJsonl(readFileSync(evPath, 'utf8')) } catch { return [] }
}

/** 增量事件读盘器：启动时记录偏移与前序 turnId，轮询时仅读取新增完整行，避免大日志重复全量解析。 */
function createIncrementalEventReader(evPath) {
  let offset = 0
  let leftover = ''
  const events = []
  const preTurnIds = new Set()

  if (evPath && existsSync(evPath)) {
    try {
      const buf = readFileSync(evPath)
      offset = buf.length
      for (const ev of parseEventsJsonl(buf.toString('utf8'))) {
        if (ev.turnId) preTurnIds.add(ev.turnId)
      }
    } catch { /* 忽略初始读错 */ }
  }

  const readNew = () => {
    if (!evPath || !existsSync(evPath)) return events
    try {
      const st = statSync(evPath)
      if (st.size < offset) {
        // 日志发生轮转，从新文件头部起读
        offset = 0
        leftover = ''
      }
      if (st.size > offset) {
        const len = st.size - offset
        const buf = Buffer.allocUnsafe(len)
        const fd = openSync(evPath, 'r')
        let bytesRead = 0
        try { bytesRead = readSync(fd, buf, 0, len, offset) } finally { closeSync(fd) }
        if (bytesRead > 0) {
          const chunk = leftover + buf.subarray(0, bytesRead).toString('utf8')
          const lastNl = chunk.lastIndexOf('\n')
          if (lastNl >= 0) {
            const complete = chunk.slice(0, lastNl + 1)
            leftover = chunk.slice(lastNl + 1)
            events.push(...parseEventsJsonl(complete))
          } else {
            leftover = chunk
          }
          offset += bytesRead
        }
      }
    } catch { /* 读盘失败返回已采集事件 */ }
    return events
  }

  return { preTurnIds, readNew }
}

/** 执行一次完整 App CDP 评测（支持 dry-run 与注入 mock CDP client）。 */
export async function runAppEval(cfg, {
  profile = '',
  effort = '',
  model = '',
  bank = 'real',
  ids = '',
  limit = 0,
  tag = '',
  suffix = DEFAULT_APP_SUFFIX,
  timeout = DEFAULT_APP_TIMEOUT_MS,
  pollMs = DEFAULT_POLL_MS,
  settlePolls = DEFAULT_SETTLE_POLLS,
  cancelDrainMs = DEFAULT_CANCEL_DRAIN_MS,
  drainPollMs = DEFAULT_DRAIN_POLL_MS,
  cdpPort = 9222,
  candidate = '',
  experiment = '',
  out = '',
  dry = false,
  client = null,
  connectCdp = null,
  sleep = defaultSleep,
  now = () => Date.now(),
  onEvent = null,
} = {}) {
  const target = resolveAppTarget({ profile, effort, model })
  const timeoutMs = parseTimeoutMs(timeout, DEFAULT_APP_TIMEOUT_MS)
  const candRef = String(experiment || candidate || '').trim()
  let effectiveCfg = cfg
  let previewExp = null
  if (candRef) {
    previewExp = loadExperiment(candRef, { root: ROOT, assetsDir: cfg?.assetsDir || join(ROOT, 'assets') })
    if (previewExp.profile !== target.profile) {
      throw new Error(`candidate/experiment=${previewExp.id} 属于 profile=${previewExp.profile}，与目标 profile=${target.profile} 不匹配`)
    }
    effectiveCfg = applyExperiment(cfg, previewExp, { candidate: true })
  }
  const livePol = compilePolicy(cfg, {
    mode: cfg?.divert?.mode || 'inject',
    model: target.expectedModel,
    maxAttempts: cfg?.divert?.maxAttempts ?? 4,
  })
  const pol = previewExp
    ? compilePolicy(effectiveCfg, {
      mode: effectiveCfg?.divert?.mode || 'inject',
      model: target.expectedModel,
      maxAttempts: effectiveCfg?.divert?.maxAttempts ?? 4,
    })
    : livePol
  const profilePolicy = {
    mode: pol.mode,
    profileId: pol.profileId,
    candidate: pol.candidate,
    promptFile: pol.promptFile,
    template: pol.template,
    strictPrecision: pol.strictPrecision,
    maxAttempts: pol.maxAttempts,
    earlyGate: pol.earlyGate,
    thinkEarlyAbort: pol.thinkEarlyAbort,
    retryOnBlocked: pol.retryOnBlocked,
    continueLock: pol.continueLock,
    policyHash: pol.policyHash,
    ...(previewExp ? {
      experimentId: previewExp.id,
      liveCandidate: livePol.candidate,
      liveConfigDiffers: livePol.candidate !== pol.candidate || livePol.policyHash !== pol.policyHash,
    } : {}),
  }
  const loaded = loadBank(cfg, bank)
  if (!loaded.probes.length) {
    throw new Error(`题库为空或不存在: ${loaded.file}`)
  }
  const probes = selectAppProbes(loaded.probes, { ids, limit })
  const runTag = String(tag || `${target.profile}-${target.effort}`).trim()
  const stateDir = cfg?.stateDir || join(ROOT, 'state')
  const outDir = join(stateDir, 'eval', 'app-runs')
  const outFile = out
    ? (isAbsolute(out) ? out : resolve(ROOT, out))
    : join(outDir, `${runTag}.json`)
  const eventsPath = eventsFilePath(cfg)
  const relBank = String(relative(ROOT, loaded.file) || loaded.file).replace(/\\/g, '/')

  const record = {
    schema: APP_EVAL_SCHEMA,
    tag: runTag,
    generatedAt: new Date(now()).toISOString(),
    updatedAt: null,
    profile: target.profile,
    effort: target.effort,
    expectedModel: target.expectedModel,
    modelLabel: target.modelLabel,
    profilePolicy,
    bank: relBank,
    suffix,
    timeoutMs,
    ids: probes.map((p) => p.id),
    results: [],
    summary: buildAppEvalSummary([]),
  }

  if (dry) {
    return {
      dry: true,
      outFile,
      eventsPath,
      target,
      profilePolicy,
      record,
      probesCount: probes.length,
    }
  }

  ensureDir(outDir)
  const saveRecord = () => {
    record.updatedAt = new Date(now()).toISOString()
    record.summary = buildAppEvalSummary(record.results)
    writeJson(outFile, record)
  }
  saveRecord()

  let activeClient = client
  let ownsClient = false
  if (!activeClient) {
    if (typeof connectCdp === 'function') {
      activeClient = await connectCdp({ port: cdpPort })
    } else {
      const { createCdpAppClient } = await import('../adapters/app/cdp.mjs')
      activeClient = await createCdpAppClient({ port: cdpPort })
    }
    ownsClient = true
  }

  const seenConversationIds = new Set()

  try {
    let selectedLabel = ''
    try {
      selectedLabel = await activeClient.selectModel(target)
      onEvent?.({ type: 'model.selected', modelLabel: selectedLabel || target.modelLabel })
    } catch (e) {
      if (!/model selector button not found/i.test(String(e?.message || ''))) throw e
    }

    for (const p of probes) {
      const t0 = now()
      let startedAtIso = new Date(t0).toISOString()
      let excludeTurnIds = new Set()
      let eventReader = null
      let promptSent = false
      let conversationId = null
      let uiBusyInfo = { busy: false, reason: 'idle', indicators: [] }
      let done = false
      let timedOut = false
      let canceled = false
      let lateEndArrived = false
      let lastObservedEndsCount = 0

      try {
        await activeClient.newConversation()
        // 新对话有时会复位或落到默认档位，确保仍是目标档位
        const currentLabel = await activeClient.selectModel(target)
        if (!selectedLabel) {
          selectedLabel = currentLabel
          onEvent?.({ type: 'model.selected', modelLabel: selectedLabel || target.modelLabel })
        }
        const promptText = String(p.prompt || '') + String(suffix ?? '')

        eventReader = createIncrementalEventReader(eventsPath)
        excludeTurnIds = eventReader.preTurnIds
        startedAtIso = new Date(now()).toISOString()

        await activeClient.sendPrompt(promptText)
        promptSent = true
        const waitStartedAt = now()
        onEvent?.({ type: 'case.sent', id: p.id, chars: promptText.length, startedAt: startedAtIso })

        let waitState = { quietCount: 0, lastStarts: 0, lastEnds: 0 }
        let lastLogBucket = -1

        while (true) {
          const elapsed = now() - waitStartedAt
          if (elapsed >= timeoutMs) break
          await sleep(Math.min(pollMs, Math.max(10, timeoutMs - elapsed)))

          const rawEvents = eventReader.readNew()
          const eventsInfo = filterTurnEvents(rawEvents, {
            expectedModel: target.expectedModel,
            profile: target.profile,
            sinceIso: startedAtIso,
            excludeTurnIds,
          })
          lastObservedEndsCount = eventsInfo.ends.length
          const uiSnap = await activeClient.getUiSnapshot()
          uiBusyInfo = assessUiBusy(uiSnap)
          waitState = evaluateWaitState({ eventsInfo, uiBusyInfo, state: waitState, settlePolls })

          const sec = Math.floor((now() - waitStartedAt) / 1000)
          const bucket5 = Math.floor(sec / 5)
          if (bucket5 > lastLogBucket) {
            lastLogBucket = bucket5
            onEvent?.({
              type: 'case.poll',
              id: p.id,
              elapsedSec: sec,
              busy: uiBusyInfo.busy,
              busyReason: uiBusyInfo.reason,
              ends: eventsInfo.ends.length,
              inFlight: eventsInfo.inFlightTurnIds.length,
            })
          }

          if (waitState.done) {
            done = true
            break
          }
        }

        // 达到 timeout 时：区分“UI 已不 busy 仅等晚到 turn.end”与“仍 busy 需要取消并 drain”
        if (!done) {
          const preDrainEvents = filterTurnEvents(eventReader.readNew(), {
            expectedModel: target.expectedModel,
            profile: target.profile,
            sinceIso: startedAtIso,
            excludeTurnIds,
          })
          const preDrainSnap = await activeClient.getUiSnapshot()
          const preDrainBusy = assessUiBusy(preDrainSnap)

          if (!preDrainBusy.busy) {
            // UI 已经空闲：给晚到的 turn.end 留出短暂落盘窗，不误点取消
            const settleDeadline = now() + cancelDrainMs
            let ws = evaluateWaitState({ eventsInfo: preDrainEvents, uiBusyInfo: preDrainBusy, state: waitState, settlePolls })
            if (ws.done) {
              done = true
            } else {
              while (now() < settleDeadline) {
                await sleep(drainPollMs)
                const evNow = filterTurnEvents(eventReader.readNew(), {
                  expectedModel: target.expectedModel,
                  profile: target.profile,
                  sinceIso: startedAtIso,
                  excludeTurnIds,
                })
                if (evNow.ends.length > lastObservedEndsCount) lateEndArrived = true
                lastObservedEndsCount = Math.max(lastObservedEndsCount, evNow.ends.length)
                const uiNow = assessUiBusy(await activeClient.getUiSnapshot())
                if (uiNow.busy) {
                  uiBusyInfo = uiNow
                  break
                }
                ws = evaluateWaitState({ eventsInfo: evNow, uiBusyInfo: uiNow, state: ws, settlePolls })
                if (ws.done) { done = true; break }
              }
            }
          }

          if (!done) {
            timedOut = true
            const latestSnap = await activeClient.getUiSnapshot()
            const latestBusy = assessUiBusy(latestSnap)
            const latestEvents = filterTurnEvents(eventReader.readNew(), {
              expectedModel: target.expectedModel,
              profile: target.profile,
              sinceIso: startedAtIso,
              excludeTurnIds,
            })
            if (latestBusy.busy || latestSnap?.cancelButtonPresent || latestEvents.inFlightTurnIds.length > 0) {
              try {
                const cRes = await activeClient.cancelActiveTurn()
                canceled = Boolean(cRes?.clicked)
              } catch { /* cancel 失败也继续 drain 收集事件 */ }
            }
            // Drain：即使已点击取消，也等代理把晚到的 turn.end 刷盘，绝不丢事件
            const drainDeadline = now() + cancelDrainMs
            while (now() < drainDeadline) {
              await sleep(drainPollMs)
              const evNow = filterTurnEvents(eventReader.readNew(), {
                expectedModel: target.expectedModel,
                profile: target.profile,
                sinceIso: startedAtIso,
                excludeTurnIds,
              })
              if (evNow.ends.length > lastObservedEndsCount) lateEndArrived = true
              lastObservedEndsCount = Math.max(lastObservedEndsCount, evNow.ends.length)
              const uiNow = assessUiBusy(await activeClient.getUiSnapshot())
              if (!uiNow.busy && evNow.inFlightTurnIds.length === 0 && (evNow.ends.length > 0 || !canceled)) {
                break
              }
            }
          }
        }

        const finishedAt = new Date(now()).toISOString()
        const finalEvents = filterTurnEvents(eventReader.readNew(), {
          expectedModel: target.expectedModel,
          profile: target.profile,
          sinceIso: startedAtIso,
          excludeTurnIds,
        })
        if (finalEvents.ends.length > lastObservedEndsCount) lateEndArrived = true

        // 抓取会话 URL 与 transcript（重试几次等磁盘写完），避免误用前序题的 conversationId
        for (let i = 0; i < 4; i++) {
          const url = await activeClient.getConversationUrl()
          const cid = extractConversationIdFromUrl(url)
          if (cid && !seenConversationIds.has(cid)) {
            conversationId = cid
            seenConversationIds.add(cid)
            break
          }
          await sleep(150)
        }
        const trPath = transcriptPathFor(cfg, conversationId)
        let trInfo = null
        if (trPath) {
          for (let i = 0; i < 4; i++) {
            trInfo = readTranscriptFileWithRetry(trPath, cfg, { expectedModel: target.expectedModel, prompt: p.prompt })
            if (trInfo && (trInfo.summary.plannerCount > 0 || i === 3)) break
            await sleep(200)
          }
        }
        const trSum = trInfo?.summary || analyzeTranscript('', { expectedModel: target.expectedModel, prompt: p.prompt })
        const outcome = resolveCaseOutcome({
          done,
          timedOut,
          canceled,
          lateEndArrived,
          ends: finalEvents.ends,
          attempts: finalEvents.attempts,
        })

        const row = {
          id: p.id,
          tier: p.tier || null,
          category: p.category || null,
          prompt: p.prompt,
          startedAt: startedAtIso,
          finishedAt,
          wallMs: Math.max(0, now() - t0),
          done: outcome.done,
          timedOut: outcome.timedOut,
          canceled: outcome.canceled,
          error: null,
          modelLabel: currentLabel || selectedLabel || target.modelLabel,
          expectedModel: target.expectedModel,
          observedModels: finalEvents.observedModels,
          conversationId,
          transcriptFile: trPath,
          starts: finalEvents.starts,
          attempts: finalEvents.attempts,
          ends: finalEvents.ends,
          turnEndSummary: outcome.turnEndSummary,
          verdict: outcome.verdict,
          attemptsCount: outcome.attemptsCount,
          responseText: trSum.responseText,
          responseBytes: trSum.responseBytes,
          transcriptVerdict: trSum.transcriptVerdict,
          transcriptStatus: trSum.transcriptStatus,
          transcriptDetail: trSum.transcriptDetail,
          usage: trSum.usage,
          oldPromptHooks: trSum.oldPromptHooks,
          transcriptHasPrompt: trSum.transcriptHasPrompt,
        }
        record.results.push(row)
        saveRecord()
        onEvent?.({ type: 'case.done', row })
      } catch (err) {
        const finishedAt = new Date(now()).toISOString()
        let finalEvents = { starts: [], attempts: [], ends: [], observedModels: [] }
        if (promptSent) {
          try {
            const raw = eventReader ? eventReader.readNew() : readRawEvents(eventsPath)
            finalEvents = filterTurnEvents(raw, {
              expectedModel: target.expectedModel,
              profile: target.profile,
              sinceIso: startedAtIso,
              excludeTurnIds,
            })
          } catch {}
          if (!conversationId) {
            try {
              const cid = extractConversationIdFromUrl(await activeClient.getConversationUrl())
              if (cid && !seenConversationIds.has(cid)) {
                conversationId = cid
                seenConversationIds.add(cid)
              }
            } catch {}
          }
        }
        const trPath = transcriptPathFor(cfg, conversationId)
        const trInfo = trPath
          ? readTranscriptFileWithRetry(trPath, cfg, { expectedModel: target.expectedModel, prompt: p.prompt })
          : null
        const trSum = trInfo?.summary || analyzeTranscript('', { expectedModel: target.expectedModel, prompt: p.prompt })
        const errorText = String(err?.stack || err?.message || err)
        const outcome = resolveCaseOutcome({
          done: false,
          timedOut: false,
          canceled,
          lateEndArrived,
          ends: finalEvents.ends,
          attempts: finalEvents.attempts,
          error: errorText,
        })

        const row = {
          id: p.id,
          tier: p.tier || null,
          category: p.category || null,
          prompt: p.prompt,
          startedAt: startedAtIso,
          finishedAt,
          wallMs: Math.max(0, now() - t0),
          done: false,
          timedOut: false,
          canceled,
          error: errorText,
          modelLabel: selectedLabel || target.modelLabel,
          expectedModel: target.expectedModel,
          observedModels: finalEvents.observedModels,
          conversationId,
          transcriptFile: trPath,
          starts: finalEvents.starts,
          attempts: finalEvents.attempts,
          ends: finalEvents.ends,
          turnEndSummary: outcome.turnEndSummary,
          verdict: outcome.verdict,
          attemptsCount: outcome.attemptsCount,
          responseText: trSum.responseText,
          responseBytes: trSum.responseBytes,
          transcriptVerdict: trSum.transcriptVerdict,
          transcriptStatus: trSum.transcriptStatus,
          transcriptDetail: trSum.transcriptDetail,
          usage: trSum.usage,
          oldPromptHooks: trSum.oldPromptHooks,
          transcriptHasPrompt: trSum.transcriptHasPrompt,
        }
        record.results.push(row)
        saveRecord()
        onEvent?.({ type: 'case.error', id: p.id, error: errorText, row })
      }
    }
  } finally {
    try { saveRecord() } catch {}
    if (ownsClient && activeClient?.close) {
      try { await activeClient.close() } catch {}
    }
  }

  return {
    dry: false,
    outFile,
    eventsPath,
    target,
    record,
    probesCount: probes.length,
  }
}

export { atomicWrite }
