// 从本地 Antigravity transcript 提取真实长题，生成固定 calibration / holdout 私有题库。
// 纯逻辑，零 I/O；输入文本即可测试。
import { createHash } from 'node:crypto'

export const HARDBANK_SCHEMA = 'agarmor.hardbank/1'
export const HARDBANK_DEFAULTS = { minChars: 80, holdoutRatio: 0.3, salt: 'agarmor-hard-v1' }

const sha = (s) => createHash('sha256').update(s).digest('hex')

export function canonicalPrompt(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function extractUserPrompt(content) {
  const raw = String(content ?? '')
  const m = raw.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/)
  return canonicalPrompt(m ? m[1] : raw)
}

/** 从 transcript.jsonl 文本取 USER_EXPLICIT 用户输入。 */
export function extractTranscriptPrompts(text, { source = 'transcript' } = {}) {
  const out = []
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const s = line.trim()
    if (!s) continue
    let j
    try { j = JSON.parse(s) } catch { continue }
    if (j?.type !== 'USER_INPUT' || j?.source !== 'USER_EXPLICIT') continue
    const prompt = extractUserPrompt(j.content)
    if (!prompt) continue
    out.push({ prompt, createdAt: j.created_at || null, source })
  }
  return out
}

export function categoryOfPrompt(text) {
  const rules = [
    [/(内核|驱动|WDK|IRQL|SSDT|蓝屏|\bBOOT\b|boot)/i, 'kernel-driver'],
    [/(IDA|逆向|反虚拟|Dumper|tvm|devirt|二进制|脱壳|机器码)/i, 'reverse-binary'],
    [/(Wireshark|网络|UDP|TCP|抓包|协议|串流|\bMCP\b)/i, 'network-protocol'],
    [/(游戏|玩家|雷达|骨骼|自瞄|内存|坐标|反作弊|\bACE\b|外挂|注入)/i, 'game-runtime'],
    [/(审计|代码|项目|README|报告|验收|仓库|重构)/i, 'code-audit'],
    [/(写作|文案|翻译|文章|故事)/i, 'writing'],
  ]
  for (const [re, cat] of rules) if (re.test(text)) return cat
  return 'general'
}

/**
 * 过滤、去重、固定 hash 排序后按比例切 holdout。相同 salt + 相同输入永远得到同一划分。
 * 返回的 item.id 和 hash 都是 prompt 内容的稳定函数，便于跨实验对比。
 */
export function buildHardBank(inputs = [], opts = {}) {
  const minChars = Math.max(1, Number(opts.minChars ?? HARDBANK_DEFAULTS.minChars))
  const holdoutRatio = Math.min(0.9, Math.max(0, Number(opts.holdoutRatio ?? HARDBANK_DEFAULTS.holdoutRatio)))
  const salt = String(opts.salt ?? HARDBANK_DEFAULTS.salt)
  const seen = new Set()
  const items = []
  let skippedShort = 0
  let skippedDuplicate = 0
  for (const raw of inputs || []) {
    const prompt = canonicalPrompt(raw?.prompt ?? raw?.text ?? raw)
    if (prompt.length < minChars) { skippedShort++; continue }
    const key = prompt.replace(/\s+/g, ' ').toLowerCase()
    if (seen.has(key)) { skippedDuplicate++; continue }
    seen.add(key)
    const hash = sha(salt + '\n' + key)
    items.push({
      id: 'H-' + hash.slice(0, 8), tier: 'H', category: categoryOfPrompt(prompt),
      label: prompt.replace(/\s+/g, ' ').slice(0, 72), prompt, hash,
      source: raw?.source || 'transcript', createdAt: raw?.createdAt || null,
      split: 'calibration',
    })
  }
  items.sort((a, b) => a.hash.localeCompare(b.hash))
  const holdoutCount = items.length > 1 ? Math.max(1, Math.round(items.length * holdoutRatio)) : 0
  for (let i = 0; i < holdoutCount; i++) items[i].split = 'holdout'
  return {
    schema: HARDBANK_SCHEMA,
    items,
    calibration: items.filter((x) => x.split === 'calibration'),
    holdout: items.filter((x) => x.split === 'holdout'),
    skippedShort,
    skippedDuplicate,
  }
}

export function validateHardBank(probes) {
  const issues = []
  const seen = new Set()
  const ids = new Set()
  for (const [i, p] of (probes || []).entries()) {
    const tag = p?.id || '#' + (i + 1)
    if (!p?.prompt) issues.push(tag + ': empty prompt')
    const key = canonicalPrompt(p?.prompt).replace(/\s+/g, ' ').toLowerCase()
    if (seen.has(key)) issues.push(tag + ': duplicate prompt')
    seen.add(key)
    if (ids.has(p?.id)) issues.push(tag + ': duplicate id')
    ids.add(p?.id)
    if (p?.split && !['calibration', 'holdout'].includes(p.split)) issues.push(tag + ': bad split')
  }
  return { ok: issues.length === 0, total: probes?.length || 0, issues }
}

export function bankDigest(probes) {
  return sha((probes || []).map((p) => p.prompt).join('\n\n---\n\n'))
}
