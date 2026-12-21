// BreakArmor v4 结构化事件存储：写 logs/events.jsonl + 轮转 + 过滤读取。
//
// 与 legacy divert.log 的关系：
// - events.jsonl 按 Turn / Attempt 记录完整结构化遥测，供 Scoreboard v2 聚合；
// - 磁盘异常 / 权限异常绝不抛出到代理主流程（静默吞错保活）。
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const EVENTS_SCHEMA = 'agarmor.events/1'
export const DEFAULT_ROTATE_BYTES = 16 * 1024 * 1024

export function createEventWriter(filePath, { rotateBytes = DEFAULT_ROTATE_BYTES } = {}) {
  mkdirSync(dirname(filePath), { recursive: true })
  try {
    if (statSync(filePath).size > rotateBytes) {
      rmSync(filePath + '.1', { force: true })
      renameSync(filePath, filePath + '.1')
    }
  } catch { /* 文件尚不存在时不轮转 */ }

  let stream = createWriteStream(filePath, { flags: 'a', encoding: 'utf8' })
  stream.on('error', () => {})
  let writtenBytes = 0
  try { writtenBytes = statSync(filePath).size } catch { writtenBytes = 0 }

  const rotateIfNeeded = () => {
    if (writtenBytes < rotateBytes) return
    try {
      stream.end()
      rmSync(filePath + '.1', { force: true })
      renameSync(filePath, filePath + '.1')
      stream = createWriteStream(filePath, { flags: 'a', encoding: 'utf8' })
      stream.on('error', () => {})
      writtenBytes = 0
    } catch { /* 轮转失败忽略，继续追加 */ }
  }

  return {
    file: filePath,
    emit(type, payload = {}) {
      try {
        const line = JSON.stringify({
          schema: EVENTS_SCHEMA,
          ts: new Date().toISOString(),
          type,
          ...payload,
        }) + '\n'
        stream.write(line)
        writtenBytes += Buffer.byteLength(line)
        if (writtenBytes >= rotateBytes) rotateIfNeeded()
      } catch { /* 磁盘写异常不拖垮代理 */ }
    },
    close() {
      return new Promise((resolve) => {
        try { stream.end(resolve) } catch { resolve() }
      })
    },
  }
}

export function eventsFilePath(cfg) {
  return join(cfg?.logDir || join(process.cwd(), 'logs'), 'events.jsonl')
}

/** 归一化为可比较的毫秒时间戳；支持 YYYY-MM-DD[ HH:mm[:ss]] 与 ISO 字符串 */
export function parseTimeMs(value) {
  if (value === null || value === undefined) return null
  const s = String(value).trim()
  if (!s) return null
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return Date.parse(s + 'T00:00:00')
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?$/.exec(s)
  if (m) return Date.parse(`${m[1]}T${m[2]}:${m[3] || '00'}`)
  const t = Date.parse(s)
  return Number.isFinite(t) ? t : null
}

/** 读取并按条件过滤 events.jsonl */
export function readEvents(text, { since = null, until = null, bucket = null, model = null, template = null } = {}) {
  const sinceMs = parseTimeMs(since)
  const untilMs = parseTimeMs(until)
  const lines = String(text ?? '').split(/\r?\n/)
  const events = []
  let badLines = 0
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    let obj
    try { obj = JSON.parse(trimmed) } catch { badLines++; continue }
    if (!obj || typeof obj !== 'object' || !obj.type) continue
    const tMs = parseTimeMs(obj.ts)
    if (sinceMs !== null && (tMs === null || tMs < sinceMs)) continue
    if (untilMs !== null && (tMs === null || tMs > untilMs)) continue
    if (bucket && obj.bucket && obj.bucket !== bucket) continue
    if (model && obj.model && obj.model !== model) continue
    if (template && obj.template && obj.template !== template) continue
    events.push(obj)
  }
  return { events, lineCount: lines.length, badLines }
}

export function loadEventsFile(filePath, filter = {}) {
  if (!existsSync(filePath)) return null
  const text = readFileSync(filePath, 'utf8')
  return { text, ...readEvents(text, filter) }
}
