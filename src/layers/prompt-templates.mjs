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

export function templateOverlay(cfg, id = activeTemplateId(cfg)) {
  const spec = BY_ID.get(id)
  if (!spec?.overlay || !cfg?.assetsDir) return ''
  try {
    const p = overlayPath(cfg, spec)
    if (!existsSync(p)) return ''
    return readFileSync(p, 'utf8').trim()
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
