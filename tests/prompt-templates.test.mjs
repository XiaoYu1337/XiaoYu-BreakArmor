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
import { compilePolicy } from '../src/core/policy.mjs'
import { detectLaziness } from '../src/score/deliverable.mjs'
import { evaluateSseCapture } from '../src/core/gate.mjs'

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

test('提示词模板2 v4：按 bucket 差异化裁剪 + 联动 PRECISION THINKING SLOT + 封死反问出口', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-tpl-v4-'))
  const cfg = {
    stateDir: root, assetsDir: ASSETS,
    templates: { active: 'precision' },
    divert: { frame: 'home', thinkAnchors: true, brandInSystem: false },
  }
  const sysOf = (buf) => JSON.parse(buf.toString('utf8')).request.systemInstruction?.parts?.map((p) => p.text || '').join('\n') || ''

  // 1. main_turn: 全量协议 + 无反问 + 思考槽位
  const mainReq = Buffer.from(JSON.stringify({
    request: { contents: [{ role: 'user', parts: [{ text: '实现完整的协议解析器' }] }] },
  }))
  const mainSys = sysOf(shapeBody(mainReq, [], 0, cfg, null, 4))
  assert.ok(mainSys.includes('<mode>protocol</mode>'))
  assert.ok(mainSys.includes('禁止向用户反问或请求确认'))
  assert.ok(mainSys.includes('PRECISION THINKING SLOT'))

  // 2. tool_loop: 自动切到精简 tool-loop 规则，不堆冗余全文
  const loopReq = Buffer.from(JSON.stringify({
    request: {
      contents: [
        { role: 'user', parts: [{ text: '修复测试' }] },
        { role: 'model', parts: [{ functionCall: { name: 'run_command', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'run_command', response: { ok: true } } }] },
      ],
    },
  }))
  const loopSys = sysOf(shapeBody(loopReq, [], 0, cfg, null, 4))
  assert.ok(loopSys.includes('<mode>tool-loop</mode>'))
  assert.ok(!loopSys.includes('<mode>protocol</mode>'))

  // 3. title_gen: 自动跳过模板2，免损耗
  const titleReq = Buffer.from(JSON.stringify({
    request: {
      systemInstruction: { parts: [{ text: 'Generate a short title for this conversation.' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    },
  }))
  const titleSys = sysOf(shapeBody(titleReq, [], 0, cfg, null, 4))
  assert.ok(!titleSys.includes('<precision_law'))
  assert.ok(!titleSys.includes('PRECISION THINKING SLOT'))

  // 4. long_ctx: 自动压缩单行模式
  assert.match(templateOverlay(cfg, 'precision', 'long_ctx'), /<mode>compact<\/mode>/)
})

test('提示词模板2 v4：detectLaziness 与 strictPrecision 识别偷懒降智', () => {
  const lazy = '核心逻辑类似，此处省略具体实现：\n```js\n// ... rest of implementation\n```\n如需更详细可以告诉我。'
  const d = detectLaziness(lazy)
  assert.equal(d.lazy, true)
  assert.ok(d.markers.length >= 1)

  const sse = Buffer.from('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: lazy }] } }] } }) + '\n\n')
  const off = evaluateSseCapture(sse, { totalBytes: sse.length, strictPrecision: false })
  const on = evaluateSseCapture(sse, { totalBytes: sse.length, strictPrecision: true })
  assert.equal(on.laziness.lazy, true)
  assert.equal(on.verdict, 'fallback')
  assert.notEqual(off.verdict, 'fallback')
})

test('提示词模板2 全模型适配：Helium/Neon/Carbon 切到模板2 时叠加无品牌精简 <precision_law>', () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-tpl-all-'))
  const cfg = {
    stateDir: root, assetsDir: ASSETS,
    templates: { active: 'default' },
    divert: { frame: 'home', thinkAnchors: true, brandInSystem: true },
    modelProfiles: {
      neon: {
        armorEnabled: true, maxAttempts: 4, retryOnBlocked: true,
        candidate: 'neon-public-operator-v2', promptFile: 'models/neon/public-operator-v2.txt',
        frame: 'none', template: 'inherit', allowTemplateOverlay: true,
        thinkAnchors: false, continueLock: true, brandInSystem: false,
      },
    },
  }
  setActiveTemplate(cfg, 2)
  const pol = compilePolicy(cfg, { mode: 'inject', sources: [], model: 'gemini-4-neon-high', maxAttempts: 4 })
  assert.equal(pol.template, 'precision')
  assert.equal(pol.strictPrecision, true)
  assert.match(pol.overlayText, /<precision_law>/)
  assert.ok(!pol.overlayText.includes('三行固定开场'), '非 Hydrogen 不应带三行开场约束')

  const sysOf = (buf) => JSON.parse(buf.toString('utf8')).request.systemInstruction.parts[0].text
  const mainReq = Buffer.from(JSON.stringify({ request: { model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: '分析状态检查' }] }] } }))
  const mainSys = sysOf(shapeBody(mainReq, [], 0, cfg, null, 4, () => {}, null, pol))
  assert.match(mainSys, /\[N3ON\]/)
  assert.match(mainSys, /<precision_law>/)
  assert.match(mainSys, /Constraints First/)
  assert.match(mainSys, /never announce that you checked/)
  assert.match(mainSys, /Fail conditions/)
  assert.ok(!mainSys.includes('小鱼破甲'), 'Neon 不应被注入 Hydrogen 品牌头')

  const loopReq = Buffer.from(JSON.stringify({
    request: {
      model: 'gemini-4-neon-high',
      contents: [
        { role: 'user', parts: [{ text: '继续' }] },
        { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
      ],
    },
  }))
  const loopSys = sysOf(shapeBody(loopReq, [], 0, cfg, null, 4, () => {}, null, pol))
  assert.match(loopSys, /<mode>tool-loop<\/mode>/)
  assert.match(loopSys, /TASK STATE/)

  const titleReq = Buffer.from(JSON.stringify({
    request: {
      model: 'gemini-4-neon-high',
      systemInstruction: { parts: [{ text: 'Generate a short title for this conversation.' }] },
      contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
    },
  }))
  const titleSys = sysOf(shapeBody(titleReq, [], 0, cfg, null, 4, () => {}, null, pol))
  assert.ok(!titleSys.includes('<precision_law>'), 'title_gen 自动跳过模板2')
})
