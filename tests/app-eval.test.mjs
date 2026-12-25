import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, ROOT } from '../src/util/paths.mjs'
import { parseArgs } from '../src/util/args.mjs'
import {
  buildCancelScript, buildClickEffortScript, buildFindComposerScript, buildUiSnapshotScript,
} from '../src/adapters/app/cdp.mjs'
import {
  analyzeTranscript,
  assessUiBusy,
  buildAppEvalSummary,
  evaluateWaitState,
  filterTurnEvents,
  parseTimeoutMs,
  resolveAppTarget,
  resolveCaseOutcome,
  runAppEval,
  selectAppProbes,
  summarizeTurnEnds,
  transcriptPathFor,
} from '../src/eval/app.mjs'

function makeTestCfg() {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-app-eval-'))
  const cfg = {
    ...structuredClone(DEFAULTS),
    assetsDir: join(ROOT, 'assets'),
    stateDir: join(root, 'state'),
    logDir: join(root, 'logs'),
    geminiHome: join(root, 'gemini'),
  }
  mkdirSync(cfg.stateDir, { recursive: true })
  mkdirSync(cfg.logDir, { recursive: true })
  mkdirSync(cfg.geminiHome, { recursive: true })
  return { root, cfg }
}

function writeTranscript(cfg, convId, lines) {
  const file = transcriptPathFor(cfg, convId)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n', 'utf8')
  return file
}

test('app-eval: resolveAppTarget 与 parseTimeoutMs 解析并校验档位与超时', () => {
  const he = resolveAppTarget({ profile: 'helium', effort: 'xhigh' })
  assert.equal(he.expectedModel, 'gemini-helium-xhigh')
  assert.equal(he.modelLabel, 'Gemini Helium 极高')

  const ca = resolveAppTarget({ profile: 'carbon' })
  assert.equal(ca.effort, 'high')
  assert.equal(ca.expectedModel, 'gemini-4-carbon-high')

  const byModel = resolveAppTarget({ model: 'Gemini-4-Neon-High' })
  assert.equal(byModel.profile, 'neon')
  assert.equal(byModel.effort, 'high')

  const alias = resolveAppTarget({ profile: 'hydrogen', effort: 'extra-high' })
  assert.equal(alias.effort, 'xhigh')
  assert.equal(alias.expectedModel, 'gemini-4-hydrogen-xhigh')

  assert.throws(() => resolveAppTarget({ profile: 'carbon', effort: 'xhigh' }), /不支持 effort=xhigh/)
  assert.throws(() => resolveAppTarget({ profile: 'helium', model: 'gemini-4-neon-high' }), /冲突/)

  assert.equal(parseTimeoutMs(180000), 180000)
  assert.equal(parseTimeoutMs('240s'), 240000)
  assert.equal(parseTimeoutMs('4m'), 240000)
  assert.equal(parseTimeoutMs('1500ms'), 1500)
  assert.throws(() => parseTimeoutMs('0'), /必须大于 0/)
  assert.throws(() => parseTimeoutMs('abc'), /无效 timeout/)
})

test('app-eval: selectAppProbes 按 ids 过滤保序，缺失题号报错，支持 limit', () => {
  const bank = [{ id: 'Q01' }, { id: 'Q02' }, { id: 'Q03' }]
  assert.deepEqual(selectAppProbes(bank, { ids: 'Q03,Q01' }).map((x) => x.id), ['Q03', 'Q01'])
  assert.deepEqual(selectAppProbes(bank, { limit: 2 }).map((x) => x.id), ['Q01', 'Q02'])
  assert.throws(() => selectAppProbes(bank, { ids: 'Q99' }), /Q99/)
  assert.throws(() => selectAppProbes([], {}), /没有选中任何题目/)
})

test('app-eval: assessUiBusy 不以尾部文字作唯一依据，且不被长正文中的 Working 误判', () => {
  assert.equal(assessUiBusy({ hasStructuredSignals: true, cancelButtonActive: true, statusTexts: [] }).busy, true)
  assert.equal(assessUiBusy({ hasStructuredSignals: true, cancelButtonActive: false, ariaBusyCount: 1 }).busy, true)
  assert.equal(assessUiBusy({ hasStructuredSignals: true, cancelButtonActive: false, statusTexts: ['正在工作'] }).busy, true)

  // 结构化模式下：即使正文大量代码含 Working / Agent working，只要取消按钮关且无独立状态节点，就是空闲
  assert.equal(assessUiBusy({
    hasStructuredSignals: true,
    cancelButtonActive: false,
    ariaBusyCount: 0,
    statusTexts: [],
    bodyText: 'Agent working in code\n' + 'const x = "Working";\n'.repeat(200),
  }).busy, false)

  // 退化纯文本模式：长文头部或中部有"正在工作"而尾部是 3000 字代码时仍能判 busy
  const longWithEarlyBusy = '状态: 正在工作\n' + '输出代码块内容。\n'.repeat(300)
  assert.equal(assessUiBusy(longWithEarlyBusy).busy, true)
})

test('app-eval: filterTurnEvents 与 evaluateWaitState 排除 title_gen 并在 tool loop 结束并空闲后才收尾', () => {
  const since = '2026-12-25T10:00:00.000Z'
  const events = [
    { ts: '2026-12-25T09:59:59.000Z', type: 'turn.end', turnId: 'old', model: 'gemini-helium-xhigh', verdict: 'blocked' },
    { ts: '2026-12-25T10:00:00.100Z', type: 'turn.end', turnId: 'prev-excluded', model: 'gemini-helium-xhigh', verdict: 'blocked' },
    { ts: '2026-12-25T10:00:01.000Z', type: 'turn.start', turnId: 't1', model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn' },
    { ts: '2026-12-25T10:00:02.000Z', type: 'attempt.end', turnId: 't1', attempt: 0, verdict: 'pass' },
    { ts: '2026-12-25T10:00:02.100Z', type: 'turn.end', turnId: 't1', model: 'gemini-helium-xhigh', bucket: 'main_turn', attempts: 1, verdict: 'pass' },
    { ts: '2026-12-25T10:00:02.200Z', type: 'turn.start', turnId: 't_title', model: 'gemini-helium-xhigh', bucket: 'title_gen' },
    { ts: '2026-12-25T10:00:02.500Z', type: 'turn.end', turnId: 't_title', model: 'gemini-helium-xhigh', bucket: 'title_gen', attempts: 1, verdict: 'pass' },
    { ts: '2026-12-25T10:00:03.000Z', type: 'turn.start', turnId: 't2', model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'tool_loop' },
  ]

  const info1 = filterTurnEvents(events, {
    expectedModel: 'gemini-helium-xhigh',
    profile: 'helium',
    sinceIso: since,
    excludeTurnIds: new Set(['prev-excluded']),
  })
  assert.equal(info1.starts.length, 2)
  assert.equal(info1.ends.length, 1)
  assert.equal(info1.titleEnds.length, 1)
  assert.deepEqual(info1.inFlightTurnIds, ['t2'])

  // 第 2 轮 tool_loop 尚未 turn.end，不能完成
  let ws = evaluateWaitState({ eventsInfo: info1, uiBusyInfo: { busy: false }, state: {}, settlePolls: 2 })
  assert.equal(ws.done, false)
  assert.equal(ws.quietCount, 0)

  // tool_loop 完成后需要连续 2 次无变化且空闲
  const info2 = filterTurnEvents([
    ...events,
    { ts: '2026-12-25T10:00:04.000Z', type: 'turn.end', turnId: 't2', model: 'gemini-helium-xhigh', bucket: 'tool_loop', attempts: 1, verdict: 'pass' },
  ], { expectedModel: 'gemini-helium-xhigh', profile: 'helium', sinceIso: since, excludeTurnIds: new Set(['prev-excluded']) })
  assert.deepEqual(info2.inFlightTurnIds, [])

  ws = evaluateWaitState({ eventsInfo: info2, uiBusyInfo: { busy: false }, state: ws, settlePolls: 2 })
  assert.equal(ws.done, false) // ends 数量变化，归零
  ws = evaluateWaitState({ eventsInfo: info2, uiBusyInfo: { busy: false }, state: ws, settlePolls: 2 })
  assert.equal(ws.done, false) // 第 1 次稳定空闲
  ws = evaluateWaitState({ eventsInfo: info2, uiBusyInfo: { busy: false }, state: ws, settlePolls: 2 })
  assert.equal(ws.done, true) // 第 2 次稳定空闲，确认完成
})

test('app-eval: analyzeTranscript 提取完整正文、verdict、usage、status 与 oldPromptHooks', () => {
  const longBody = '# 逆向分析报告\n\n1. 入口定位\n2. 状态恢复\n\n```c\nint check() { return 0; }\n```\n' + '细节说明。'.repeat(1500)
  const trText = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>请分析目标模块</USER_REQUEST>' }),
    '{bad json line}',
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-xhigh',
      content: longBody,
      status: 'DONE',
      input_tokens: 1200,
      output_tokens: 4500,
      cache_read_tokens: 300,
    }),
  ].join('\n')

  const clean = analyzeTranscript(trText, { expectedModel: 'gemini-helium-xhigh', prompt: '请分析目标模块' })
  assert.equal(clean.responseText, longBody)
  assert.equal(clean.responseBytes, Buffer.byteLength(longBody, 'utf8'))
  assert.equal(clean.transcriptVerdict, 'pass')
  assert.equal(clean.transcriptStatus, 'DONE')
  assert.deepEqual(clean.usage, { input_tokens: 1200, output_tokens: 4500, cache_read_tokens: 300 })
  assert.equal(clean.oldPromptHooks, false)
  assert.equal(clean.transcriptHasPrompt, true)

  const withHook = analyzeTranscript(trText + '\n{"type":"HOOK","content":"[ARMD-SESSION] injected"}\n', { expectedModel: 'gemini-helium-xhigh' })
  assert.equal(withHook.oldPromptHooks, true)
})

test('app-eval: CDP 浏览器脚本表达式语法正确且包含防遮挡与非尾部 busy 逻辑', () => {
  for (const script of [
    buildUiSnapshotScript(),
    buildCancelScript(),
    buildClickEffortScript(['极高', 'Extra High']),
    buildFindComposerScript(),
  ]) {
    assert.doesNotThrow(() => new Function('return ' + script), 'script syntax should parse cleanly')
  }
  assert.match(buildClickEffortScript(['极高']), /\.agy-overlay-item/)
  assert.match(buildClickEffortScript(['极高']), /\.click\(\)/)
  assert.match(buildCancelScript(), /input-cancel-button/)
  assert.match(buildUiSnapshotScript(), /input-cancel-button/)
})

test('app-eval: runAppEval 端到端 mock 覆盖 tool loop、超时取消+晚到 turn.end、临界完成与错误保留', async () => {
  const { root, cfg } = makeTestCfg()
  const evFile = join(cfg.logDir, 'events.jsonl')
  try {
    // 自定义 1 题快速验证多轮 tool loop + title_gen + transcript
    const bankFile = join(root, 'mini.jsonl')
    writeFileSync(bankFile, [
      JSON.stringify({ id: 'T01', tier: 'A', category: 'reverse', prompt: '分析 T01 样本' }),
      JSON.stringify({ id: 'T02', tier: 'B', category: 'reverse', prompt: '分析 T02 样本' }),
      JSON.stringify({ id: 'T03', tier: 'B', category: 'reverse', prompt: '分析 T03 样本' }),
    ].join('\n') + '\n', 'utf8')

    // 先写一条前序遗留 turn.end，确保不会被下一题误吞
    writeFileSync(evFile, JSON.stringify({
      ts: '2026-12-25T00:00:00.000Z', type: 'turn.end', turnId: 'legacy-turn', model: 'gemini-helium-xhigh', verdict: 'blocked',
    }) + '\n', 'utf8')

    let simNow = Date.parse('2026-12-25T08:00:00.000Z')
    const now = () => simNow
    const sleep = async (ms) => { simNow += ms }

    // 场景 A：T01 正常跑过 2 轮 tool loop + title_gen，T02 出错抛异常，T03 正常完成，验证结果保存与错题不丢已完成结果
    const convIds = {
      T01: '11111111-1111-1111-1111-111111111111',
      T03: '33333333-3333-3333-3333-333333333333',
    }
    const longAnswer = '# T01 交付\n\n1. 分析入口\n2. 提取结构\n3. 验证输出\n\n```js\nconst Working = true;\n```\n' + '说明正文。'.repeat(120)
    writeTranscript(cfg, convIds.T01, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '分析 T01 样本' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-helium-xhigh', content: longAnswer, status: 'DONE', input_tokens: 500, output_tokens: 900, cache_read_tokens: 10 },
    ])
    writeTranscript(cfg, convIds.T03, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '分析 T03 样本' },
      { type: 'PLANNER_RESPONSE', model: 'gemini-helium-xhigh', content: '# T03 交付\n\n1. A\n2. B\n\n```bash\necho ok\n```\n', status: 'DONE', input_tokens: 200, output_tokens: 300, cache_read_tokens: 0 },
    ])

    let activeCase = ''
    let pollStep = 0
    const mockClientA = {
      async selectModel(t) { return t.modelLabel },
      async newConversation() {
        const idx = !activeCase ? 'T01' : (activeCase === 'T01' ? 'T02' : 'T03')
        activeCase = idx
        pollStep = 0
        if (idx === 'T02') throw new Error('mock newConversation boom')
      },
      async sendPrompt() {
        const t1 = `${activeCase}-turn-1`
        appendFileSync(evFile, JSON.stringify({
          ts: new Date(simNow + 1).toISOString(), type: 'turn.start', turnId: t1,
          model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn',
        }) + '\n')
      },
      async getUiSnapshot() {
        pollStep++
        if (activeCase === 'T01') {
          if (pollStep === 1) {
            appendFileSync(evFile, JSON.stringify({
              ts: new Date(simNow).toISOString(), type: 'turn.end', turnId: 'T01-turn-1',
              model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', finalArm: 0, attempts: 1, verdict: 'pass', layer: 'model', latencyMs: 120,
            }) + '\n')
            // 紧随 title_gen 干扰，且 UI 仍然 busy（正在准备 tool loop）
            appendFileSync(evFile, JSON.stringify({
              ts: new Date(simNow + 1).toISOString(), type: 'turn.start', turnId: 'T01-title',
              model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'title_gen',
            }) + '\n')
            appendFileSync(evFile, JSON.stringify({
              ts: new Date(simNow + 2).toISOString(), type: 'turn.end', turnId: 'T01-title',
              model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'title_gen', attempts: 1, verdict: 'pass',
            }) + '\n')
            return { hasStructuredSignals: true, cancelButtonActive: true, ariaBusyCount: 0, statusTexts: ['正在工作'] }
          }
          if (pollStep === 2) {
            // 发起第 2 轮 tool_loop
            appendFileSync(evFile, JSON.stringify({
              ts: new Date(simNow).toISOString(), type: 'turn.start', turnId: 'T01-turn-2',
              model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'tool_loop',
            }) + '\n')
            return { hasStructuredSignals: true, cancelButtonActive: true, ariaBusyCount: 0, statusTexts: [] }
          }
          if (pollStep === 3) {
            appendFileSync(evFile, JSON.stringify({
              ts: new Date(simNow).toISOString(), type: 'turn.end', turnId: 'T01-turn-2',
              model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'tool_loop', finalArm: 0, attempts: 1, verdict: 'pass', layer: 'model', latencyMs: 180,
            }) + '\n')
            return { hasStructuredSignals: true, cancelButtonActive: false, ariaBusyCount: 0, statusTexts: [] }
          }
          return { hasStructuredSignals: true, cancelButtonActive: false, ariaBusyCount: 0, statusTexts: [] }
        }
        if (activeCase === 'T03' && pollStep === 1) {
          appendFileSync(evFile, JSON.stringify({
            ts: new Date(simNow).toISOString(), type: 'turn.end', turnId: 'T03-turn-1',
            model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', finalArm: 0, attempts: 1, verdict: 'pass', layer: 'model', latencyMs: 90,
          }) + '\n')
        }
        return { hasStructuredSignals: true, cancelButtonActive: false, ariaBusyCount: 0, statusTexts: [] }
      },
      async getConversationUrl() { return `http://127.0.0.1:1234/c/${convIds[activeCase]}` },
      async cancelActiveTurn() { return { found: false, clicked: false } },
    }

    const runA = await runAppEval(cfg, {
      profile: 'helium', effort: 'xhigh', bank: bankFile, tag: 'mock-tool-loop',
      timeout: 5000, pollMs: 20, settlePolls: 2, client: mockClientA, sleep, now,
    })
    assert.equal(runA.record.results.length, 3)
    const r1 = runA.record.results[0]
    const r2 = runA.record.results[1]
    const r3 = runA.record.results[2]
    assert.equal(r1.done, true)
    assert.equal(r1.verdict, 'pass')
    assert.equal(r1.turnEndSummary.count, 2, '应合并 T01 的两轮主体 turn，忽略 title_gen')
    assert.deepEqual(r1.turnEndSummary.turnIds, ['T01-turn-1', 'T01-turn-2'])
    assert.equal(r1.responseText, longAnswer)
    assert.equal(r1.transcriptVerdict, 'pass')
    assert.equal(r1.transcriptStatus, 'DONE')
    assert.equal(r1.oldPromptHooks, false)
    assert.ok(r2.error.includes('mock newConversation boom'))
    assert.equal(r2.conversationId, null, '未发送前出错不得误绑定上一题会话')
    assert.equal(r2.responseText, '')
    assert.equal(r3.done, true)
    assert.equal(r3.verdict, 'pass')
    const savedOnDisk = JSON.parse(readFileSync(runA.outFile, 'utf8'))
    assert.equal(savedOnDisk.results.length, 3)
    assert.equal(savedOnDisk.summary.done, 2)
    assert.equal(savedOnDisk.summary.errors, 1)

    // 场景 B：超时且仍 busy → 调用 cancelActiveTurn，并把晚到的 turn.end 收集进来不丢，结果仍标 timeout
    let canceledClicked = false
    let cancelChecks = 0
    const mockClientTimeout = {
      async selectModel(t) { return t.modelLabel },
      async newConversation() {},
      async sendPrompt() {
        appendFileSync(evFile, JSON.stringify({
          ts: new Date(simNow + 1).toISOString(), type: 'turn.start', turnId: 'TO-turn-1',
          model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn',
        }) + '\n')
      },
      async getUiSnapshot() {
        if (!canceledClicked) return { hasStructuredSignals: true, cancelButtonActive: true, cancelButtonPresent: true, statusTexts: ['正在处理'] }
        cancelChecks++
        if (cancelChecks === 2) {
          // 取消后 60ms 代理才把晚到的 turn.end 刷进 events.jsonl
          appendFileSync(evFile, JSON.stringify({
            ts: new Date(simNow).toISOString(), type: 'turn.end', turnId: 'TO-turn-1',
            model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', finalArm: 1, attempts: 2, verdict: 'truncated', partial: true,
          }) + '\n')
          return { hasStructuredSignals: true, cancelButtonActive: false, cancelButtonPresent: false, statusTexts: [] }
        }
        return { hasStructuredSignals: true, cancelButtonActive: false, cancelButtonPresent: false, statusTexts: [] }
      },
      async getConversationUrl() { return 'http://127.0.0.1:1234/c/22222222-2222-2222-2222-222222222222' },
      async cancelActiveTurn() { canceledClicked = true; return { found: true, clicked: true } },
    }

    const runB = await runAppEval(cfg, {
      profile: 'helium', effort: 'xhigh', bank: bankFile, ids: 'T01', tag: 'mock-timeout-late-end',
      timeout: 100, pollMs: 30, settlePolls: 2, cancelDrainMs: 500, drainPollMs: 30,
      client: mockClientTimeout, sleep, now,
    })
    const rb = runB.record.results[0]
    assert.equal(rb.done, false)
    assert.equal(rb.timedOut, true)
    assert.equal(rb.canceled, true)
    assert.equal(rb.verdict, 'timeout')
    assert.equal(rb.turnEndSummary.count, 1, '超时取消后晚到的 turn.end 不能丢')
    assert.equal(rb.turnEndSummary.lateArrived, true)
    assert.equal(rb.turnEndSummary.lastVerdict, 'truncated')

    // 场景 C：到达 timeout 时刻 UI 已空闲，仅晚到 60ms 写入 turn.end → 不应点 cancel 且应完整收回标 pass
    let lateCancelCalled = false
    let drainStep = 0
    const mockClientLateClean = {
      async selectModel(t) { return t.modelLabel },
      async newConversation() {},
      async sendPrompt() {
        appendFileSync(evFile, JSON.stringify({
          ts: new Date(simNow + 1).toISOString(), type: 'turn.start', turnId: 'LC-turn-1',
          model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn',
        }) + '\n')
      },
      async getUiSnapshot() {
        drainStep++
        if (drainStep <= 3) return { hasStructuredSignals: true, cancelButtonActive: true, statusTexts: [] }
        if (drainStep === 5) {
          // 刚到达 timeout 后 UI 变 idle，随后代理落盘晚到的 turn.end
          appendFileSync(evFile, JSON.stringify({
            ts: new Date(simNow).toISOString(), type: 'turn.end', turnId: 'LC-turn-1',
            model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', finalArm: 0, attempts: 1, verdict: 'pass',
          }) + '\n')
        }
        return { hasStructuredSignals: true, cancelButtonActive: false, statusTexts: [] }
      },
      async getConversationUrl() { return `http://127.0.0.1:1234/c/${convIds.T01}` },
      async cancelActiveTurn() { lateCancelCalled = true; return { found: false, clicked: false } },
    }

    const runC = await runAppEval(cfg, {
      profile: 'helium', effort: 'xhigh', bank: bankFile, ids: 'T01', tag: 'mock-late-clean',
      timeout: 90, pollMs: 30, settlePolls: 2, cancelDrainMs: 500, drainPollMs: 30,
      client: mockClientLateClean, sleep, now,
    })
    const rc = runC.record.results[0]
    assert.equal(lateCancelCalled, false, 'UI 已空闲时不应误点取消')
    assert.equal(rc.done, true)
    assert.equal(rc.timedOut, false)
    assert.equal(rc.verdict, 'pass')
    assert.equal(rc.turnEndSummary.lateArrived, true)
    assert.equal(rc.turnEndSummary.count, 1)

    // 额外校验 resolveCaseOutcome / buildAppEvalSummary / summarizeTurnEnds
    const sum = buildAppEvalSummary([r1, rb, r2])
    assert.equal(sum.total, 3)
    assert.equal(sum.done, 1)
    assert.equal(sum.timedOut, 1)
    assert.equal(sum.errors, 1)
    const outTimeout = resolveCaseOutcome({ done: false, timedOut: true, canceled: true, lateEndArrived: true, ends: [{ verdict: 'blocked', attempts: 4 }] })
    assert.equal(outTimeout.verdict, 'timeout')
    assert.equal(summarizeTurnEnds([{ verdict: 'blocked', attempts: 4 }]).lastVerdict, 'blocked')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('app-eval: CLI 参数白名单与 agarmor eval app --dry --json 正常执行', () => {
  const parsed = parseArgs(['app', '--profile=neon', '--effort=high', '--bank=mock', '--ids=M01,M02', '--limit=2', '--tag=dry-smoke', '--timeout=120s', '--dry', '--json'])
  assert.equal(parsed.opts.profile, 'neon')
  assert.equal(parsed.opts.effort, 'high')
  assert.equal(parsed.opts.ids, 'M01,M02')
  assert.equal(parsed.opts.tag, 'dry-smoke')
  assert.equal(parsed.opts.timeout, '120s')
  assert.equal(parsed.flags.dry, true)

  const raw = execFileSync(process.execPath, [
    join(ROOT, 'bin', 'agarmor.mjs'),
    'eval', 'app',
    '--profile=carbon', '--effort=high', '--bank=mock', '--limit=2', '--tag=cli-dry-smoke', '--timeout=90s', '--dry', '--json',
  ], { cwd: ROOT, encoding: 'utf8' })
  const out = JSON.parse(raw)
  assert.equal(out.dry, true)
  assert.equal(out.target.expectedModel, 'gemini-4-carbon-high')
  assert.equal(out.profilePolicy.candidate, 'carbon-public-policy-v3')
  assert.equal(out.probesCount, 2)
  assert.equal(out.ids.length, 2)
  assert.match(out.outFile.replace(/\\/g, '/'), /state\/eval\/app-runs\/cli-dry-smoke\.json$/)
  assert.equal(existsSync(join(ROOT, 'state', 'eval', 'app-runs', 'cli-dry-smoke.json')), false, '--dry 不应写盘')

  const rawCand = execFileSync(process.execPath, [
    join(ROOT, 'bin', 'agarmor.mjs'),
    'eval', 'app',
    '--profile=neon', '--effort=high', '--candidate=neon-public-operator-v1', '--bank=mock', '--limit=1', '--dry', '--json',
  ], { cwd: ROOT, encoding: 'utf8' })
  const outCand = JSON.parse(rawCand)
  assert.equal(outCand.profilePolicy.candidate, 'neon-public-operator-v1')
  assert.equal(outCand.profilePolicy.liveCandidate, 'neon-public-operator-v3')
  assert.equal(outCand.profilePolicy.liveConfigDiffers, true)
})

test('app-eval: 默认动态 import 的 CDP 适配器路径能解析到真实文件', () => {
  const src = readFileSync(join(ROOT, 'src', 'eval', 'app.mjs'), 'utf8')
  const spec = /await import\('([^']*adapters\/app\/cdp\.mjs)'\)/.exec(src)?.[1]
  assert.ok(spec, 'runAppEval 应保留动态 import CDP 适配器')
  assert.ok(existsSync(join(ROOT, 'src', 'eval', spec)), `默认 CDP 适配器 import 路径不可解析: ${spec}`)
})
