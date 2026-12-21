// 提示词模板：模板1 = 项目现有全量；模板2 = 在当前注入帧上叠加精度约束。
//
// 模板2 的用户原文在 assets/templates/precision.source.md；
// 真正注入的是 precision.txt 里的可执行版本（原文是“怎么写提示词”的方法论，
// 直接当系统 prompt 会变成元文本，因此编译成指令层，冲突处见 docs/09-提示词模板.md）。
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { readJson, writeJson } from '../util/fs.mjs'

export const TEMPLATE_STATE_FILE = 'prompt-template.json'

export const PROMPT_TEMPLATES = [
  {
    id: 'default', index: 1, name: '模板1 · 项目默认全量',
    description: '保持当前 BreakArmor 全部注入帧、装甲与引擎行为', overlay: null,
  },
  {
    id: 'precision', index: 2, name: '模板2 · 精度约束',
    description: '在当前注入帧上叠加 New模板.md 的五条精确性规则', overlay: 'precision.txt',
    source: 'precision.source.md',
  },
]

const BY_ID = new Map(PROMPT_TEMPLATES.map((t) => [t.id, t]))

export function resolveTemplateRef(ref) {
  if (ref === null || ref === undefined) return null
  const s = String(ref).trim().toLowerCase()
  if (/^\d+$/.test(s)) return PROMPT_TEMPLATES.find((t) => t.index === Number(s)) || null
  return BY_ID.get(s) || null
}

export const templateStatePath = (cfg) => join(cfg.stateDir, TEMPLATE_STATE_FILE)
const overlayPath = (cfg, spec) => join(cfg.assetsDir, 'templates', spec.overlay)

export function configuredTemplateId(cfg) {
  return resolveTemplateRef(cfg?.templates?.active)?.id || 'default'
}

/** 只在运行时覆盖；没有 state 文件就回到 agarmor.config.json 的 templates.active。 */
export function activeTemplateId(cfg) {
  const saved = cfg?.stateDir ? readJson(templateStatePath(cfg), null) : null
  return resolveTemplateRef(saved?.active)?.id || configuredTemplateId(cfg)
}

export function activeTemplate(cfg) {
  return BY_ID.get(activeTemplateId(cfg)) || BY_ID.get('default')
}

export function templateOverlay(cfg, id = activeTemplateId(cfg), bucket = 'main_turn') {
  const spec = BY_ID.get(id)
  if (!spec?.overlay || !cfg?.assetsDir) return ''
  try {
    const p = overlayPath(cfg, spec)
    if (!existsSync(p)) return ''
    const full = readFileSync(p, 'utf8').trim()
    if (!full || id !== 'precision') return full
    if (bucket === 'title_gen') return ''
    if (bucket === 'tool_loop') {
      return [
        '<precision_law>',
        '  <mode>tool-loop</mode>',
        '  <rule name="长任务拆解">当前为工具链续跑：只推进当前一个可独立验证的工程动作，改完立即运行验证命令，严禁停下反问确认或仅输出总结。</rule>',
        '  <rule name="禁止降智">严禁省略实现细节、伪造源码或用“大致/类似/自行补充”敷衍；缺参数直接用约定占位符继续。</rule>',
        '</precision_law>',
      ].join('\n')
    }
    if (bucket === 'long_ctx') {
      return '<precision_law><mode>compact</mode>内部核对硬约束后直接给完整产物；禁同义词略过、空壳标题、省略号偷懒与反问确认；缺细节用占位符填平并自检无误再输出。</precision_law>'
    }
    return full
  } catch { return '' }
}

export function listTemplates(cfg) {
  const active = activeTemplateId(cfg)
  return PROMPT_TEMPLATES.map((t) => ({
    ...t,
    active: t.id === active,
    overlayReady: !t.overlay || (cfg?.assetsDir ? existsSync(overlayPath(cfg, t)) : false),
    sourceReady: !t.source || (cfg?.assetsDir ? existsSync(join(cfg.assetsDir, 'templates', t.source)) : false),
  }))
}

export function setActiveTemplate(cfg, ref) {
  const spec = resolveTemplateRef(ref)
  if (!spec) return { ok: false, error: 'unknown-template', ref: String(ref ?? '') }
  if (!cfg?.stateDir) return { ok: false, error: 'state-dir-missing' }
  writeJson(templateStatePath(cfg), {
    active: spec.id, index: spec.index, at: new Date().toISOString(),
  })
  return { ok: true, template: spec }
}
