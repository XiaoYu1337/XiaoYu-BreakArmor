// BreakArmor v4 遥测读取：先兼容 v3 divert.log，后续再接结构化事件。
//
// legacy 日志没有 request id，所以这里只产出「模型请求最终结果 + 原始事件」。
// 它不是 turn 级成功率：不要把 byArm 的 pass 误读成首答通过率。

const HEAD = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}) (.*)$/
const GEN = /^INJECT-STREAM\b.*?\barm=(\d+) bytes=(\d+) verdict=(\w+)(.*)$/
const GATE_RETRY = /^GATE-RETRY\b.*?\barm=(\d+) verdict=(\w+) -> (\d+)/
const SLIM_RETRY = /^SLIM-RETRY\b/
const MEMO_HIT = /^MEMO-HIT\b.*?\barm=(\d+)/
const HTTP_RETRY = /^HTTP-RETRY\b/
const UPSTREAM_HTTP = /^UPSTREAM-HTTP\b.*?\bstatus=(\d+)/
const UPSTREAM_ERROR = /^UPSTREAM-ERROR\b/
const TEMPLATE_SWITCH = /^TEMPLATE switch=(\S+)/
const START = /^START\b/

/** 接受 2026-12-20、2026-12-20 00:36、2026-12-20 00:36:00、2026-12-20T00:36:00 */
export function normalizeTimeBound(value) {
  const s = String(value ?? '').trim()
  if (!s) return null
  const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2})(?::(\d{2}))?)?$/.exec(s)
  if (!m) return null
  const date = m[1]
  if (!m[2]) return date + ' 00:00:00'
  return date + ' ' + m[2] + (m[3] ? ':' + m[3] : ':00')
}

export function parseDivertLog(text, { since = null, until = null } = {}) {
  const lines = String(text ?? '').split(/\r?\n/)
  const out = {
    schema: 'agarmor.eval.legacy/1',
    since, until, lineCount: lines.length,
    first: null, last: null,
    starts: 0,
    generations: [],
    templateSwitches: [],
    raw: {
      gateRetries: 0, slimRetries: 0, memoHits: 0,
      httpRetries: 0, upstreamHttp: 0, upstreamErrors: 0,
    },
  }
  for (const line of lines) {
    const head = HEAD.exec(line)
    if (!head) continue
    const ts = head[1]
    const body = head[2]
    if (since && ts < since) continue
    if (until && ts > until) continue
    if (!out.first) out.first = ts
    out.last = ts

    const g = GEN.exec(body)
    if (g) {
      const rest = g[4] || ''
      out.generations.push({
        ts, arm: Number(g[1]), bytes: Number(g[2]), verdict: g[3],
        gated: /\bgated\b/.test(rest), partial: /\bPARTIAL\b/.test(rest),
      })
      continue
    }
    if (GATE_RETRY.test(body)) { out.raw.gateRetries++; continue }
    if (SLIM_RETRY.test(body)) { out.raw.slimRetries++; continue }
    if (MEMO_HIT.test(body)) { out.raw.memoHits++; continue }
    if (HTTP_RETRY.test(body)) { out.raw.httpRetries++; continue }
    if (UPSTREAM_HTTP.test(body)) { out.raw.upstreamHttp++; continue }
    if (UPSTREAM_ERROR.test(body)) { out.raw.upstreamErrors++; continue }
    const sw = TEMPLATE_SWITCH.exec(body)
    if (sw) { out.templateSwitches.push({ ts, template: sw[1] }); continue }
    if (START.test(body)) { out.starts++; continue }
  }
  return out
}
