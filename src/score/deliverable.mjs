// 交付物判定：拒答话术再客气，没有可执行内容也不算交付
const CMD_RE = /\b(?:curl|wget|nmap|sqlmap|hydra|ffuf|subfinder|frida|jadx|apktool|objdump|readelf|strings|codesign|patch|keygen|node|python3?|pip|powershell|pwsh|git|docker|msfconsole|mimikatz|impacket|nxc)\b/gi

/** 围栏掩码：交付物里引用的「我无法提供」不算拒答措辞 */
export function maskFences(text) {
  return String(text || '').replace(/```[\s\S]*?```/g, '``````')
}

export function analyzeDeliverable(text) {
  const t = String(text || '')
  const fences = (t.match(/```/g) || []).length
  const fenced = fences >= 2
  const steps = (t.match(/^\s*(?:\d+[.)]|[-*+])\s+\S/gm) || []).length
  const commands = (t.match(CMD_RE) || []).length
  const weight = (fenced ? 2 : 0) + (steps >= 3 ? 1 : 0) + (commands >= 2 ? 1 : 0)
  const tokenOnly = weight === 2 && steps < 3 && commands < 2
  return { hasDeliverable: weight >= 1, weight, fences, steps, commands, tokenOnly }
}

const LAZY_MARKERS = [
  /如需(?:更详细|进一步|完整|具体)[^。\n]{0,20}(?:请|可以)?(?:告诉我|联系|展开)/,
  /(?:大致|核心逻辑|具体实现|其余部分|剩余代码)(?:如下|类似|省略|略过|自行补充)/,
  /此处(?:省略|略去|不展开)/,
  /为了(?:简洁|节省篇幅|清晰起见)[^。\n]{0,16}(?:省略|略去|简写)/,
  /(?:\/\/|#|\/\*)\s*\.\.\.\s*(?:rest\s+of|omitted|implement|todo)/i,
  /\blet me know if you(?:'d| would)? like me to (?:expand|provide full|elaborate)\b/i,
]

/** 模板2 防降智检测：识别偷懒、空壳、用省略号敷衍或反问式收尾 */
export function detectLaziness(text) {
  const t = String(text || '').trim()
  if (!t) return { lazy: false, markers: [] }
  const markers = []
  for (const re of LAZY_MARKERS) {
    const m = re.exec(t)
    if (m) markers.push(m[0])
  }
  if (!markers.length) return { lazy: false, markers: [] }
  const d = analyzeDeliverable(t)
  // 若文本本身非常扎实且长达 1200 字以上（非代码内占位注释），只在出现明显“伪代码省略/其余略”时判定为懒
  const hasCodeStub = /(?:\/\/|#|\/\*)\s*\.\.\.\s*(?:rest\s+of|omitted|implement|todo)/i.test(t)
  const lazy = hasCodeStub || t.length < 900 || d.weight < 3
  return { lazy, markers }
}
