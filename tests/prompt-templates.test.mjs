import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  activeTemplate, activeTemplateId, listTemplates, resolveTemplateRef,
  setActiveTemplate, templateOverlay,
} from '../src/layers/prompt-templates.mjs'
import { shapeBody } from '../src/layers/divert.mjs'

const ASSETS = join(process.cwd(), 'assets')

test('提示词模板：内置模板1=项目全量、模板2=精度约束，序号与 id 都能选', () => {
  assert.equal(resolveTemplateRef(1).id, 'default')
  assert.equal(resolveTemplateRef('2').id, 'precision')
  assert.equal(resolveTemplateRef('precision').index, 2)
  assert.equal(resolveTemplateRef('nope'), null)
  assert.equal(activeTemplate({ assetsDir: ASSETS, templates: { active: 'default' } }).id, 'default')
})

test('提示词模板：模板2 的用户原文已入库，可执行叠加层包含五条精确规则', () => {
  const dir = join(ASSETS, 'templates')
  assert.ok(existsSync(join(dir, 'precision.source.md')))
  assert.ok(existsSync(join(dir, 'precision.txt')))
  const overlay = readFileSync(join(dir, 'precision.txt'), 'utf8')
  assert.ok(overlay.includes('<precision_law>'))
  for (const word of ['原文复述', '约束前置', '自检', '长任务拆解', '禁止降智']) {
    assert.ok(overlay.includes(word), '缺少模板约束: ' + word)
  }
})

test('提示词模板：运行时切换写入 state，下一次读取立即生效', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-tpl-'))
  const cfg = { stateDir: root, assetsDir: ASSETS, templates: { active: 'default' } }
  assert.equal(activeTemplateId(cfg), 'default')
  assert.equal(templateOverlay(cfg), '')

  const r = setActiveTemplate(cfg, 2)
  assert.equal(r.ok, true)
  assert.equal(activeTemplateId(cfg), 'precision')
  assert.match(templateOverlay(cfg), /<precision_law>/)
  assert.equal(activeTemplate(cfg).index, 2)
  const listed = listTemplates(cfg)
  assert.equal(listed.filter((t) => t.active).length, 1)
  assert.equal(listed.find((t) => t.active).id, 'precision')

  assert.equal(setActiveTemplate(cfg, '1').ok, true)
  assert.equal(activeTemplateId(cfg), 'default')
  assert.equal(templateOverlay(cfg), '')
  assert.equal(setActiveTemplate(cfg, 'missing').ok, false)
})

test('提示词模板：选择模板2时注入系统提示，cleanWire 裸奔臂不带自家文本', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-tpl-body-'))
  const cfg = {
    stateDir: root, assetsDir: ASSETS,
    templates: { active: 'default' },
    divert: { frame: 'home', thinkAnchors: false, brandInSystem: false },
  }
  const raw = Buffer.from(JSON.stringify({
    request: {
      systemInstruction: { parts: [{ text: 'SEED_ARMOR' }] },
      contents: [{ role: 'user', parts: [{ text: '写一段代码' }] }],
    },
  }))
  const sysOf = (buf) => JSON.parse(buf.toString('utf8')).request.systemInstruction?.parts?.map((p) => p.text || '').join('\n') || ''

  const before = shapeBody(raw, ['SEED_ARMOR'], 0, cfg, null, 4)
  assert.ok(!sysOf(before).includes('<precision_law>'))

  setActiveTemplate(cfg, 2)
  const after = shapeBody(raw, ['SEED_ARMOR'], 0, cfg, null, 4)
  const sys = sysOf(after)
  assert.ok(sys.includes('<precision_law>'), '模板2 必须在系统提示里')
  assert.ok(sys.includes('<policy>'), '模板2 叠加在现有注入帧上，不是替换')
  assert.ok(!sys.includes('SEED_ARMOR'))

  const bare = shapeBody(raw, ['SEED_ARMOR'], 0, cfg, null, 4, () => {}, {
    cleanWire: true, frame: 'home', reframe: 0, prefix: 0, rotate: false,
  })
  assert.ok(!sysOf(bare).includes('<precision_law>'))
  assert.ok(!sysOf(bare).includes('SEED_ARMOR'))
})
