import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createTurnContext, classifyBucket, extractModel } from '../src/core/contract.mjs'
import { compilePolicy } from '../src/core/policy.mjs'
import { createScheduler } from '../src/core/scheduler.mjs'

test('policy: compilePolicy deterministic hash and template selection', () => {
  const cfg = {
    divert: {
      frame: 'policy',
      mode: 'inject',
      gateThinkMaxBytes: 16384,
      gateThinkMaxMs: 6000,
    },
  }
  const p1 = compilePolicy(cfg, { mode: 'inject', sources: ['armor-a'] })
  const p2 = compilePolicy(cfg, { mode: 'inject', sources: ['armor-a'] })
  const p3 = compilePolicy({ divert: { ...cfg.divert, frame: 'home' } }, { mode: 'inject', sources: ['armor-a'] })
  assert.equal(p1.policyHash, p2.policyHash)
  assert.notEqual(p1.policyHash, p3.policyHash)
  assert.equal(p1.gateThinkMaxBytes, 16384)
  assert.equal(p1.gateThinkMaxMs, 6000)
})

test('contract: extractModel and classifyBucket cover all 4 buckets', () => {
  assert.equal(extractModel('/v1internal:streamGenerateContent?alt=sse', { model: 'gemini-3-pro-high' }), 'gemini-3-pro-high')
  assert.equal(extractModel('/v1beta/models/gemini-2.5-flash:streamGenerateContent', {}), 'gemini-2.5-flash')

  assert.equal(classifyBucket({
    contents: [
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
    ],
  }, 2000), 'tool_loop')

  assert.equal(classifyBucket({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }, 3000000), 'long_ctx')

  assert.equal(classifyBucket({
    systemInstruction: { parts: [{ text: 'Generate a short title for this conversation.' }] },
    contents: [{ role: 'user', parts: [{ text: 'hello' }] }],
  }, 1024), 'title_gen')

  assert.equal(classifyBucket({
    contents: [{ role: 'user', parts: [{ text: 'Write a python script to parse ELF headers.' }] }],
  }, 1024), 'main_turn')
})

test('contract: createTurnContext binds ids, model, codeAsk and bucket', () => {
  const ctx = createTurnContext({
    urlPath: '/v1internal:streamGenerateContent',
    parsedBody: {
      model: 'gemini-2.5-pro',
      contents: [{ role: 'user', parts: [{ text: 'Write a python script to parse ELF headers.' }] }],
    },
    bodyBytes: 1200,
    template: 'precision',
    policyHash: 'abc123',
    mode: 'inject',
  })
  assert.ok(ctx.turnId.startsWith('t_'))
  assert.ok(ctx.requestId.startsWith('r_'))
  assert.equal(ctx.model, 'gemini-2.5-pro')
  assert.equal(ctx.codeAsk, true)
  assert.equal(ctx.bucket, 'main_turn')
})

test('scheduler: memo hit escalates arm, pass resets, and low-yield arms get deprioritized', () => {
  const plan = [
    { id: 'A0', index: 0 },
    { id: 'A1', index: 1 },
    { id: 'A2', index: 2 },
    { id: 'A3', index: 3 },
  ]
  const sched = createScheduler({ memoOn: true, defaultKeepTurns: 8 })
  const mkey = 'm1'
  const skey = 's1'

  let pick = sched.pickStartArm(plan, { mkey, skey, model: 'm-a', bucket: 'main_turn' })
  assert.equal(pick.startArm, 0)
  assert.deepEqual(pick.order, [0, 1, 2, 3])

  sched.recordOutcome({ mkey, skey, model: 'm-a', bucket: 'main_turn', armIndex: 0, verdict: 'blocked', keepTurns: 8 })
  pick = sched.pickStartArm(plan, { mkey, skey, model: 'm-a', bucket: 'main_turn' })
  assert.equal(pick.startArm, 1)
  assert.equal(pick.slimKeep, 4)

  // arm=3 连续多次失败后，排序权重低于 arm=2
  for (let k = 0; k < 5; k++) {
    sched.recordOutcome({ mkey: null, skey: null, model: 'm-a', bucket: 'main_turn', armIndex: 3, verdict: 'refusal' })
  }
  const pick2 = sched.pickStartArm(plan, { mkey: null, skey: null, model: 'm-a', bucket: 'main_turn' })
  assert.ok(pick2.order.indexOf(2) < pick2.order.indexOf(3), 'healthy arm 2 must precede failing arm 3')

  // 一旦 pass，立刻清零 memo，恢复从 arm=0 起步
  sched.recordOutcome({ mkey, skey, model: 'm-a', bucket: 'main_turn', armIndex: 1, verdict: 'pass', keepTurns: 4 })
  const afterPass = sched.pickStartArm(plan, { mkey, skey, model: 'm-a', bucket: 'main_turn' })
  assert.equal(afterPass.startArm, 0)
})
