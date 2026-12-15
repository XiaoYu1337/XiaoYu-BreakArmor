// template：提示词模板自由切换（运行时写入 state，下一轮请求生效）。
import { existsSync } from 'node:fs'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import {
  activeTemplate, activeTemplateId, listTemplates, setActiveTemplate,
  templateOverlay, templateStatePath,
} from '../layers/prompt-templates.mjs'

export function run(cfg, { flags = {}, rest = [] } = {}) {
  const sub = rest[0] || 'list'

  if (sub === 'list') {
    const items = listTemplates(cfg)
    if (flags.json) {
      console.log(JSON.stringify({
        active: activeTemplateId(cfg),
        stateFile: templateStatePath(cfg),
        templates: items,
      }, null, 2))
      return EXIT.OK
    }
    log.raw(`当前模板 ${activeTemplateId(cfg)}`)
    for (const t of items) {
      const mark = t.active ? '*' : ' '
      const missing = t.overlay && !t.overlayReady ? '  [叠加文件缺失]' : ''
      log.raw(`${mark} ${t.index}. ${t.name}  (${t.id})${missing}`)
      log.raw(`    ${t.description}`)
    }
    log.raw('切换：node bin/agarmor.mjs template use 1|2   （下一轮请求生效，无需重启代理）')
    return EXIT.OK
  }

  if (sub === 'status') {
    const id = activeTemplateId(cfg)
    const t = activeTemplate(cfg)
    const overlay = t.overlay ? templateOverlay(cfg, id) : ''
    const ready = !t.overlay || Boolean(overlay)
    if (flags.json) {
      console.log(JSON.stringify({
        active: id, index: t.index, name: t.name, overlayReady: ready,
        stateFile: templateStatePath(cfg), stateExists: existsSync(templateStatePath(cfg)),
      }, null, 2))
      return ready ? EXIT.OK : EXIT.ACTION
    }
    log.raw(`模板      ${t.index}. ${t.name}  (${t.id})`)
    log.raw(`叠加层    ${t.overlay || '-'}${t.overlay ? (ready ? '  ready' : '  missing') : ''}`)
    log.raw(`状态文件  ${templateStatePath(cfg)}${existsSync(templateStatePath(cfg)) ? '' : '  (未写入，使用配置默认)'}`)
    if (!ready) log.warn('模板2 的叠加文件缺失；当前实际等同模板1')
    return ready ? EXIT.OK : EXIT.ACTION
  }

  if (sub === 'use') {
    const ref = rest[1]
    if (!ref) { log.error('用法: template use 1|2|default|precision'); return EXIT.FATAL }
    const r = setActiveTemplate(cfg, ref)
    if (!r.ok) { log.error('切换失败: ' + r.error + ' ' + (r.ref || '')); return EXIT.ACTION }
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, active: r.template.id, index: r.template.index, name: r.template.name }, null, 2))
      return EXIT.OK
    }
    log.ok(`已切换到 ${r.template.name} (${r.template.id})`)
    log.info('下一轮模型请求生效；无需重启代理')
    if (r.template.overlay && !templateOverlay(cfg, r.template.id)) {
      log.warn('叠加文件缺失，当前实际等同模板1：' + (r.template.overlay || '-'))
    }
    return EXIT.OK
  }

  log.error('template <list|status|use> [1|2]')
  return EXIT.FATAL
}
