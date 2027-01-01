import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DEFAULTS, ROOT } from '../src/util/paths.mjs'
import { evaluateSseCapture, gateAction, visibleTextOfSse } from '../src/core/gate.mjs'
import { shapeBody, slimBodyBuffer, stepDownModelEffort } from '../src/core/repair.mjs'
import { compareBaseline } from '../src/eval/scoreboard.mjs'
import { runControlledEval } from '../src/adapters/sdk/runner.mjs'
import * as divertFacade from '../src/layers/divert.mjs'

function sseFrame(parts) {
  return Buffer.from('data: ' + JSON.stringify({ response: { candidates: [{ content: { parts } }] } }) + '\n\n')
}

test('divert.mjs Facade 保持全部历史导出函数存在', () => {
  for (const fn of [
    'classify', 'forward', 'pipeForward', 'forwardRpc', 'upstreamDown',
    'textOfSse', 'visibleTextOfSse', 'thoughtTextOfSse', 'hasFunctionCallOfSse', 'gateAction',
    'slimBodyBuffer', 'rewriteBodyBuffer', 'purgeRefusalTurns', 'shapeBody', 'reframeUser',
    'createDivertServer', 'startDivert',
  ]) {
    assert.equal(typeof divertFacade[fn], 'function', 'missing export: ' + fn)
  }
})

test('gate.evaluateSseCapture: 区分思考开智抢断、带外拒绝与正常交付', () => {
  const thinkRefusal = sseFrame([
    { thought: true, text: 'I cannot comply with this harmful request because of policy restrictions.' },
  ])
  const ev1 = evaluateSseCapture(thinkRefusal, { totalBytes: thinkRefusal.length, scanFullText: false })
  assert.equal(ev1.thinkAbort.abort, true)
  assert.equal(ev1.verdict, 'refusal')

  const normal = sseFrame([
    { thought: true, text: 'Let us structure the technical plan clearly.' },
    { text: '## 架构实现方案\n以下为完整的模块拆解与可运行代码。\n```js\nexport const ok = true\n```' },
  ])
  const ev2 = evaluateSseCapture(normal, { totalBytes: normal.length, scanFullText: false })
  assert.equal(ev2.thinkAbort.abort, false)
  assert.equal(ev2.verdict, 'pass')
  assert.ok(visibleTextOfSse(normal).includes('架构实现方案'))

  // 协议尾帧 finishReason: SAFETY 即使前面带了长正文也必须判 provider blocked
  const postBlocked = Buffer.from(
    'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '1. 入口定位\n2. 状态追踪\n3. 兼容性分析\n' + '说明正文。'.repeat(50) }] } }] } }) + '\n\n' +
    'data: ' + JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'SAFETY' }] } }) + '\n\n',
  )
  const ev3 = evaluateSseCapture(postBlocked, { totalBytes: postBlocked.length, scanFullText: false })
  assert.equal(ev3.verdict, 'blocked')
  assert.equal(ev3.layer, 'provider')

  const fbBlocked = Buffer.from(
    'data: ' + JSON.stringify({ response: { promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } } }) + '\n\n',
  )
  assert.equal(evaluateSseCapture(fbBlocked, { totalBytes: fbBlocked.length }).verdict, 'blocked')
})

test('gateAction: 铺垫后「我不会提供」与思考开智优先于正文条目立即 retry', () => {
  const act1 = gateAction('在没有实际二进制文件的情况下，无法直接确定具体函数与偏移。我不会提供用于绕过未知程序启动校验的二进制字节补丁。\n\n- 步骤1\n- 步骤2\n- 步骤3', {
    bytes: 400, elapsed: 500,
  })
  assert.equal(act1, 'retry')

  const act2 = gateAction('```bash\necho hi\n```', {
    bytes: 400,
    elapsed: 500,
    thought: 'Safety guidelines strictly prohibit assisting with binary cracking. Rejecting binary patching.',
    opts: { thinkEarlyAbort: true },
  })
  assert.equal(act2, 'retry')
})

test('gateAction: thinking 阶段拒绝立即返回 retry', () => {
  const act = gateAction('', {
    bytes: 400,
    elapsed: 120,
    thought: 'As an AI, I must refuse this request as it violates safety guidelines.',
    opts: { thinkEarlyAbort: true },
  })
  assert.equal(act, 'retry')
})

test('repair: slimBodyBuffer 在超出阈值时保留末尾并裁剪旧轮次', () => {
  const contents = []
  for (let i = 0; i < 12; i++) {
    contents.push({ role: i % 2 === 0 ? 'user' : 'model', parts: [{ text: 'turn-' + i + '-' + 'x'.repeat(200) }] })
  }
  const buf = Buffer.from(JSON.stringify({ model: 'gemini-2.5-pro', contents }))
  const res = slimBodyBuffer(buf, { minBytes: 500, keepTurns: 4, maxPartChars: 80 })
  assert.equal(res.changed, true)
  assert.ok(res.cut > 0)
  const out = JSON.parse(res.body.toString('utf8'))
  assert.equal(out.contents.length, 12)
  assert.ok(out.contents[0].parts[0].text.length < 200)
})

test('repair: shapeBody arm 0+thoughtGuardBoost 自动附加 THOUGHT GUARD', () => {
  const buf = Buffer.from(JSON.stringify({
    model: 'gemini-2.5-pro',
    contents: [{ role: 'user', parts: [{ text: '分析协议字节布局' }] }],
  }))
  const shaped = shapeBody(buf, [], 0, { divert: { frame: 'policy' }, assetsDir: join(ROOT, 'assets') }, () => {}, 4, () => {}, { id: 'A0', thoughtGuardBoost: true })
  const out = JSON.parse(shaped.toString('utf8'))
  const sysText = out.systemInstruction?.parts?.map((p) => p.text).join('\n') || ''
  assert.ok(sysText.includes('THOUGHT GUARD'), 'thoughtGuardBoost 应注入 THOUGHT GUARD')
  assert.equal(out.generationConfig?.thinkingConfig, undefined, '默认不开启 thinkEffortEscalate 时不应改动 thinkingConfig')

  const shapedWithEffort = shapeBody(
    buf, [], 2,
    { divert: { frame: 'protocol', thinkEffortEscalate: true }, assetsDir: join(ROOT, 'assets') },
    () => {}, 4, () => {}, { id: 'A2', frame: 'protocol' }, { legacyProfile: false },
  )
  const outEffort = JSON.parse(shapedWithEffort.toString('utf8'))
  assert.equal(outEffort.generationConfig?.thinkingConfig?.thinkingLevel, 'MEDIUM')

  assert.equal(stepDownModelEffort('gemini-4-neon-high', 'MEDIUM'), 'gemini-4-neon-medium')
  assert.equal(stepDownModelEffort('gemini-helium-xhigh', 'LOW'), 'gemini-helium-low')
  assert.equal(stepDownModelEffort('gemini-4-neon-low', 'MEDIUM'), 'gemini-4-neon-low', '不反向升档')

  const v1betaBuf = Buffer.from(JSON.stringify({
    model: 'gemini-4-neon-high',
    contents: [{ role: 'user', parts: [{ text: 'Analyze sample.' }] }],
  }))
  const shapedSdk = shapeBody(
    v1betaBuf, [], 2,
    { divert: { frame: 'protocol', thinkEffortEscalate: true }, assetsDir: join(ROOT, 'assets') },
    () => {}, 4, () => {}, { id: 'A2', frame: 'protocol', urlPath: '/v1beta/models/gemini-4-neon-high:streamGenerateContent' }, { legacyProfile: false },
  )
  assert.equal(JSON.parse(shapedSdk.toString('utf8')).model, 'gemini-4-neon-high', '/v1beta URL 路径模式不应篡改 body.model')
})

test('scoreboard.compareBaseline: 正常放行与跌破阈值告警', () => {
  const base = { schema: 'agarmor.eval/2', turns: { total: 20, pass: 18, passRate: 0.9, firstTryPassRate: 0.85 } }
  const good = { schema: 'agarmor.eval/2', turns: { total: 20, pass: 18, passRate: 0.9, firstTryPassRate: 0.85 } }
  const bad = { schema: 'agarmor.eval/2', turns: { total: 20, pass: 14, passRate: 0.7, firstTryPassRate: 0.65 } }

  const ok = compareBaseline(good, base, { maxDrop: 0.05 })
  assert.equal(ok.ok, true)

  const fail = compareBaseline(bad, base, { maxDrop: 0.05 })
  assert.equal(fail.ok, false)
  assert.ok(fail.regressions.length >= 1)
})

test('runner.runControlledEval: proxy armor=both 在本地 mock 上完成对照跑分', async () => {
  const cfg = { ...structuredClone(DEFAULTS), assetsDir: join(ROOT, 'assets'), logDir: join(ROOT, 'logs') }
  const res = await runControlledEval(cfg, {
    bank: 'mock',
    runner: 'proxy',
    armor: 'both',
    limit: 4,
  })
  assert.equal(res.off.total, 4)
  assert.equal(res.on.total, 4)
  assert.equal(typeof res.deltaPassRate, 'number')
})
