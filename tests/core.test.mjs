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

  // 4 臂末臂 blocked 后不死锁在单一 [3]：下一轮自动轮转且保留全部备选臂
  for (const i of [0, 1, 2]) {
    sched.recordOutcome({ mkey: 'm-blk', skey: 's-blk', model: 'm-b', bucket: 'main_turn', armIndex: i, verdict: 'blocked' })
  }
  sched.recordOutcome({ mkey: 'm-blk', skey: 's-blk', model: 'm-b', bucket: 'main_turn', armIndex: 3, verdict: 'blocked' })
  const rotated1 = sched.pickStartArm(plan, { mkey: 'm-blk', skey: 's-blk', model: 'm-b', bucket: 'main_turn' })
  assert.notEqual(rotated1.startArm, 3, '末臂 blocked 后不得继续锁定单一 arm=3 起步')
  assert.equal(rotated1.order.length, 4, '轮转时必须保留完整 4 臂序列')
  assert.equal(new Set(rotated1.order).size, 4)

  // 非末臂（如 arm=1）blocked 后下一轮 startArm=2，也必须保留跳过的 [0, 1] 凑足全部 4 臂
  sched.recordOutcome({ mkey: 'm-mid', skey: 's-mid', model: 'm-c', bucket: 'main_turn', armIndex: 1, verdict: 'blocked' })
  const midPick = sched.pickStartArm(plan, { mkey: 'm-mid', skey: 's-mid', model: 'm-c', bucket: 'main_turn' })
  assert.equal(midPick.startArm, 2)
  assert.deepEqual(midPick.order.slice(0, 2), [2, 3], '高阶臂 [2, 3] 仍应优先执行')
  assert.equal(midPick.order.length, 4, 'blocked 命中非末臂时不得把 4 臂预算缩水成 [2, 3]')
  assert.equal(new Set(midPick.order).size, 4)

  // arm=2 blocked 后，下一轮应先尝试未试过的末臂 arm=3，不能直接跳回 arm=0；arm=3 也 blocked 才轮转
  sched.recordOutcome({ mkey: 'm-pen', skey: 's-pen', model: 'm-d', bucket: 'main_turn', armIndex: 2, verdict: 'blocked' })
  const reachLast = sched.pickStartArm(plan, { mkey: 'm-pen', skey: 's-pen', model: 'm-d', bucket: 'main_turn' })
  assert.equal(reachLast.startArm, 3, 'arm=2 blocked 后必须推进到尚未尝试的 arm=3')
  assert.equal(reachLast.order.length, 4)
  sched.recordOutcome({ mkey: 'm-pen', skey: 's-pen', model: 'm-d', bucket: 'main_turn', armIndex: 3, verdict: 'blocked' })
  const afterLast = sched.pickStartArm(plan, { mkey: 'm-pen', skey: 's-pen', model: 'm-d', bucket: 'main_turn' })
  assert.notEqual(afterLast.startArm, 3, '真的跑过 arm=3 仍 blocked 后才轮转离开末臂')

  // 反风车机制：同一个 (model, bucket) 下 arm=0 连续失败 >= 2 次且 arm=1 已验证可 pass 时，后续轮次直接从 arm=1 起步，不再弹回 arm=0 空耗
  for (let round = 1; round <= 2; round++) {
    sched.recordOutcome({ mkey: `pin-${round}`, skey: 's-pin', model: 'm-pin', bucket: 'tool_loop', armIndex: 0, verdict: 'blocked', skipSlim: true })
    const pHit = sched.pickStartArm(plan, { mkey: `pin-${round}`, skey: 's-pin', model: 'm-pin', bucket: 'tool_loop' })
    assert.equal(pHit.sessHit?.skipSlim, true)
    assert.equal(pHit.slimKeep, 8, 'skipSlim=true 时不得把 keepTurns 砍半成 4')
    sched.recordOutcome({ mkey: `pin-${round}`, skey: 's-pin', model: 'm-pin', bucket: 'tool_loop', armIndex: 1, verdict: 'pass' })
  }
  const learned = sched.pickStartArm(plan, { mkey: 'pin-3', skey: 's-pin', model: 'm-pin', bucket: 'tool_loop' })
  assert.equal(learned.startArm, 1, 'arm=0 连败 2 次后，即使上轮 arm=1 已 pass 清空 memo，下一轮也应直接从高胜率 arm=1 起步')
  assert.equal(learned.hitSource, 'stats')
})
