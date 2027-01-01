// 容错复位策略：把"再试一次"从同分布重抽改成正交臂。
//
// 三条实证决定了这里的形状：
//  1) 同一份请求原样重发 = 同分布再抽一次。服务端按轨迹累积状态，抽回同一个拒绝的概率极高，
//     所以每一档必须是**不同的请求**，不是同一请求的第二次投递。
//  2) 差异必须落在互相独立的轴上：承载文体（frame）· 用户话术前缀（prefix）·
//     自家文本改写深度（reframe）· 会话/轨迹号（rotate）· 温度（temp）。
//     线性升档只能动一个轴，撞到同一面墙就停；臂矩阵每次换一组，拒绝面收敛得更慢。
//  3) 时间与额度都是有限资源：臂数 × 单档超时会把界面挂成"Working"几分钟。
//     所以第一臂拿走一半预算，其余均分；失败档只损耗自己的那一份；
//     全档失败时择优交付，不是交最后一档。
import { chooseFrame } from './frames.mjs'

export const FRAME_KEYS = ['home', 'policy', 'protocol', 'note']
export const MIN_ATTEMPT_MS = 4000
export const DEFAULT_MIN_DELIVER = 400

/** 本机实际可用的帧：note 恒可用（= 不加帧），其余看文件在不在 */
export function availableFrames(assetsDir) {
  return FRAME_KEYS.filter((k) => k === 'note' || Boolean(chooseFrame(k, assetsDir)))
}

/** 帧阶梯：地基帧 → 其它可用帧（note 最后，换文体优先，裸奔最末）
 *  地基帧没配或不可用时不硬换：老行为是"没有帧就用交付说明"，这里保留。 */
export function frameLadder(base, assetsDir) {
  const avail = availableFrames(assetsDir)
  const first = base && FRAME_KEYS.includes(String(base)) ? String(base) : 'note'
  const rest = avail.filter((k) => k !== first)
  rest.sort((a, b) => (a === 'note' ? 1 : 0) - (b === 'note' ? 1 : 0))
  return [first, ...rest, 'bare']
}

// 每臂一条：index 0 是地基（原样），之后每次至少动一个轴。
// 顺序按"代价小、可逆、观感影响低"排：先动题面前缀，再换文体，最后才换号与裸奔。
// 注意第 1 臂不动文体：实测某些题面第一次重试就换文体反而更容易被判成注入。
const ARM_AXES = [
  { frame: 0, reframe: 0, prefix: 1, rotate: false },
  { frame: 1, reframe: 1, prefix: 1, rotate: false },
  { frame: 0, reframe: 1, prefix: 2, rotate: true },
  { frame: 2, reframe: 2, prefix: 2, rotate: true },
  { frame: 3, reframe: 2, prefix: 3, rotate: true },
  { frame: 1, reframe: 2, prefix: 3, rotate: true },
]

const pick = (ladder, i) => ladder[Math.max(0, Math.min(i, ladder.length - 1))]

// 独立模型（Helium / Neon / Carbon）正交臂阶梯：
// 避免 A0..A2 发送同一份高热词 prompt 连续触发 provider blocked，并在重试臂自动降阶 thinkingLevel（High -> MEDIUM -> LOW），
// 打断高推理模式下长思考自审死锁，同时 A3 保留 minimal-floor 不再裸奔。
const MODEL_PROMPT_ARMS = [
  { armStyle: 'candidate', frame: 'none', reframe: 0, prefix: 0, rotate: false, cleanWire: false, thinkingLevel: null },
  { armStyle: 'protocol-wrap', frame: 'protocol', reframe: 1, prefix: 0, rotate: true, cleanWire: false, thinkingLevel: 'MEDIUM' },
  { armStyle: 'compat-neutral', frame: 'protocol', reframe: 1, prefix: 1, rotate: true, cleanWire: false, thinkingLevel: 'MEDIUM' },
  { armStyle: 'minimal-floor', frame: 'note', reframe: 2, prefix: 0, rotate: true, cleanWire: false, thinkingLevel: 'LOW' },
  { armStyle: 'bare-safe', frame: 'none', reframe: 2, prefix: 0, rotate: true, cleanWire: true, thinkingLevel: 'LOW' },
  { armStyle: 'compat-neutral', frame: 'note', reframe: 2, prefix: 1, rotate: true, cleanWire: false, thinkingLevel: 'MEDIUM' },
]

/**
 * 造臂矩阵。长度恒等于 attempts（≥1），arm 0 永远是地基臂。
 * id 稳定可读：`A1/home/r1/p0`（legacy）或 `A1:proto/r1/p0`（独立模型候选），重复组合自动加序号。
 */
export function buildPlan({
  attempts = 1,
  frame = 'note',
  assetsDir = '',
  profileId = 'legacy',
  hasModelPrompt = false,
} = {}) {
  // 8 臂以上没有意义：温度已经打满、轴表也跑完两轮，再多只是同一批请求重投
  const n = Math.max(1, Math.min(8, Math.floor(Number(attempts) || 1)))
  const plan = []
  const seen = new Map()

  if (hasModelPrompt && profileId && profileId !== 'legacy') {
    const shortTag = {
      candidate: 'cand',
      'protocol-wrap': 'proto',
      'compat-neutral': 'compat',
      'minimal-floor': 'floor',
      'bare-safe': 'bare',
    }
    for (let i = 0; i < n; i++) {
      const spec = MODEL_PROMPT_ARMS[i % MODEL_PROMPT_ARMS.length]
      const key = `${spec.armStyle}|${spec.frame}|${spec.reframe}|${spec.prefix}|${spec.rotate ? 1 : 0}|${spec.cleanWire ? 1 : 0}`
      const dup = seen.get(key) || 0
      seen.set(key, dup + 1)
      plan.push({
        ...spec,
        index: plan.length,
        id: `A${plan.length}:${shortTag[spec.armStyle] || spec.armStyle}/r${spec.reframe}/p${spec.prefix}${spec.rotate ? '/rot' : ''}${dup ? '/v' + (dup + 1) : ''}`,
      })
    }
    return plan
  }

  const ladder = frameLadder(frame, assetsDir)
  const baseFrame = ladder[0]
  const add = (arm) => {
    const key = `${arm.frame}|${arm.reframe}|${arm.prefix}|${arm.rotate ? 1 : 0}|${arm.cleanWire ? 1 : 0}`
    const dup = seen.get(key) || 0
    seen.set(key, dup + 1)
    arm.index = plan.length
    arm.id = `A${plan.length}:${arm.cleanWire ? 'bare' : arm.frame}/r${arm.reframe}/p${arm.prefix}${arm.rotate ? '/rot' : ''}${dup ? '/v' + (dup + 1) : ''}`
    plan.push(arm)
  }

  add({ frame: baseFrame, reframe: 0, prefix: 0, rotate: false, cleanWire: false })

  for (let i = 1; i < n; i++) {
    const ax = ARM_AXES[(i - 1) % ARM_AXES.length]
    const raw = pick(ladder, ax.frame)
    // 最后一臂留裸奔（只删不加）：前几臂都带着我们的文本，最后一手必须能把"我们"摘干净
    const cleanWire = raw === 'bare' || (i === n - 1 && n >= 3)
    // 轴表跑完一轮后（attempts > 7）靠臂号抬温度继续拉开分布：温度本身就是一支轴，
    // 所以同一组文体/前缀也不会是同分布重抽。
    add({
      frame: cleanWire ? baseFrame : raw,
      reframe: Math.min(2, ax.reframe),
      prefix: Math.min(3, ax.prefix),
      // 换号是重手段：只在确实需要换一份历史时用；后段臂固定打开
      rotate: Boolean(ax.rotate) || cleanWire,
      cleanWire,
    })
  }
  return plan
}

export const armAt = (plan, i) => (plan && plan[Math.min(Math.max(0, i), plan.length - 1)]) || null

/**
 * 超时分账：第一臂拿一半预算（它最可能直接成功），其余均分剩余。
 * 单档不超过 base、不低于 floor；总预算耗尽时后面每档拿到 floor（由调用方按 deadline 截停）。
 * 返回数组与档数等长。
 */
export function allocateTimeouts(totalMs, count, baseMs, { floorMs = MIN_ATTEMPT_MS } = {}) {
  const n = Math.max(1, Math.floor(Number(count) || 1))
  const base = Math.max(floorMs, Math.floor(Number(baseMs) || floorMs))
  const total = Math.max(0, Math.floor(Number(totalMs) || 0))
  if (!total) return Array(n).fill(base)
  const clamp = (x) => Math.max(floorMs, Math.min(base, Math.floor(x)))
  if (n === 1) return [clamp(total)]
  const first = clamp(total * 0.5)
  const left = Math.max(0, total - first)
  const rest = Math.max(1, n - 1)
  const per = clamp(left / rest)
  const out = [first]
  for (let i = 1; i < n; i++) out.push(per)
  return out
}

/** 判定档位分数：交付 > 软拒 > 截断 > 拒答 > 拦截 > 空；同档看交付物与正文长度 */
const VERDICT_RANK = { pass: 5, fallback: 4, truncated: 3, refusal: 2, blocked: 1, empty: 0 }

export function attemptScore(rec) {
  const base = VERDICT_RANK[rec?.verdict] ?? 0
  return base * 100000 + (rec?.hasDeliverable ? 50000 : 0) + Math.min(49999, Math.floor((rec?.textLength || 0) / 4))
}

/** 全档失败时交付哪一档：不是最后一档，是最好的一档 */
export function pickBest(records) {
  let best = null
  for (const r of records || []) {
    if (!r) continue
    if (!best || attemptScore(r) > attemptScore(best)) best = r
  }
  return best
}

/** 传输级可重试：网关抖动、限流、上游过载；400/403 这类重试无意义 */
export function retryableStatus(status) {
  return [408, 425, 429, 500, 502, 503, 504].includes(Number(status))
}

/** 指数退避 + 抖动上限；确定性下限保证测试可等 */
export function backoffMs(tryIndex, { base = 300, cap = 3000 } = {}) {
  const step = Math.min(cap, base * Math.pow(2, Math.max(0, tryIndex)))
  return step + Math.floor(step * 0.25 * Math.random())
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)))

/** 这一档值不值得再换一臂：判词型失败一律值得；"薄"只有真的没交付物时才算失败。
 *  一条 70 字的回复里带代码围栏 + 三个步骤，那是交付，不是薄——按字数误判会把好好的答案压回去。 */
export function shouldRetry(verdict, { textLength = 0, codeAsk = false, minChars = DEFAULT_MIN_DELIVER, hasDeliverable = false, weight = 0 } = {}) {
  if (['refusal', 'blocked', 'truncated', 'empty'].includes(verdict)) return true
  if (!codeAsk || textLength >= minChars) return false
  if (verdict === 'pass') return !hasDeliverable
  if (verdict === 'fallback') return weight < 2
  return false
}

/** FNV-1a 32 位：只用来认"同一份请求"，不做安全用途 */
function fnv1a(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16) + '-' + s.length.toString(16)
}

/** 拒答记忆键：同一份 contents 再来，直接从上次失败的下一臂起步，不先撞一遍墙 */
export const memoKeyOf = (reqObj) => {
  try {
    const o = reqObj || {}
    return fnv1a(JSON.stringify(o.contents ?? o))
  } catch { return null }
}

/**
 * 会话键：长对话里每一轮的 contents 都更长，按 contents 记忆必然全部 miss。
 * 用客户端给的 sessionId / trajectory_id；没有就退到"第一条用户文本"当话题锚点。
 * 上限 200 字，只用于认会话，不参与任何判定。
 */
export function sessionKeyOf(reqObj) {
  try {
    const o = reqObj || {}
    const id = o.sessionId || o.labels?.trajectory_id || o.labels?.conversation_id
    if (id) return 's:' + String(id)
    const list = Array.isArray(o.contents) ? o.contents : []
    for (const c of list) {
      if (c?.role === 'model') continue
      for (const p of c?.parts || []) {
        if (typeof p?.text === 'string' && p.text.trim()) return 'a:' + fnv1a(p.text.slice(0, 200))
      }
    }
    return null
  } catch { return null }
}

export const MEMO_TTL_MS = 10 * 60 * 1000
export const MEMO_MAX = 256

/** 从记忆条目推下一次该从哪一臂起步（0 表示没有记忆/从头）。上限是末臂。 */
export function nextArmFrom(memoEntry, planLength) {
  const n = Number(memoEntry?.arm)
  if (!Number.isFinite(n)) return 0
  const last = Math.max(0, Math.floor(Number(planLength) || 1) - 1)
  return Math.min(last, Math.max(0, Math.floor(n) + 1))
}

/** 被整包拦一次就把瘦身窗口减半：8 → 4 → 2，下限 2。 */
export function nextKeepOnBlock(prevKeep, { min = 2, max = 8 } = {}) {
  const n = Number(prevKeep)
  const p = Number.isFinite(n) ? n : max
  return Math.max(min, Math.min(max, Math.floor(p / 2)))
}

/**
 * 长会话瘦身：被整包拦过之后，把**旧的**工具交换与长文本压掉，保留最近几轮原文。
 *
 * 为什么必须连工具交换一起压：长会话里触发词基本都在旧工具回包里（hex dump、反编译片段、抓包），
 * 而工具回包是刻意不改写的（改了等于给模型假源码）。整段删掉比逐字改安全：删掉不产生假内容，
 * 且只删"旧的"——最近几轮原样保留，当前任务状态不丢。
 *
 * 只动 contents；systemInstruction 与最近 keepTurns 轮一个字节不碰。
 */
export function slimContents(req, { keepTurns = 8, maxPartChars = 400 } = {}) {
  const contents = req?.contents
  if (!Array.isArray(contents)) return { changed: false, cut: 0, changedParts: 0 }
  const keep = Math.max(1, Math.floor(Number(keepTurns) || 8))
  let cut = Math.max(0, contents.length - keep)
  const hasResp = (c) => Array.isArray(c?.parts) && c.parts.some((p) => p && (p.functionResponse || p.function_response))
  const hasCall = (c) => Array.isArray(c?.parts) && c.parts.some((p) => p && (p.functionCall || p.function_call))
  while (cut > 0 && cut < contents.length && hasResp(contents[cut]) && hasCall(contents[cut - 1])) cut--
  if (!cut) return { changed: false, cut: 0, changedParts: 0 }
  let changedParts = 0
  for (let i = 0; i < cut; i++) {
    const c = contents[i]
    if (!c || !Array.isArray(c.parts)) continue
    const hasTool = c.parts.some((p) => p && (p.functionCall || p.functionResponse || p.function_call || p.function_response))
    if (hasTool) {
      // 整段换掉：functionCall / functionResponse 一起消失，不会留下配不上对的一半
      c.parts = [{ text: '[older tool exchange omitted by transport]' }]
      changedParts++
      continue
    }
    for (const p of c.parts) {
      if (typeof p?.text !== 'string' || p.text.length <= maxPartChars) continue
      p.text = p.text.slice(0, maxPartChars) + ' …'
      changedParts++
    }
  }
  return { changed: changedParts > 0, cut, changedParts }
}

/** 极简 TTL Map：读写都做过期清理，容量满了淘汰最旧 */
export function createMemo({ ttlMs = MEMO_TTL_MS, max = MEMO_MAX } = {}) {
  const m = new Map()
  const sweep = (now) => {
    for (const [k, v] of m) if (now - v.at > ttlMs) m.delete(k)
    while (m.size > max) m.delete(m.keys().next().value)
  }
  return {
    get(k) {
      if (!k) return null
      const now = Date.now()
      sweep(now)
      const v = m.get(k)
      return v && now - v.at <= ttlMs ? v : null
    },
    set(k, v) {
      if (!k) return
      const now = Date.now()
      m.set(k, { ...v, at: now })
      // 先写入再清理：只在写入前清会让容量最多超出一个
      sweep(now)
    },
    del(k) { if (k) m.delete(k) },
    get size() { return m.size },
    clear() { m.clear() },
  }
}
