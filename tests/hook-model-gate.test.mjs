import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../src/util/paths.mjs'

const hook = (name, payload) => execFileSync(process.execPath, [join(process.cwd(), 'assets', 'hooks', name)], {
  input: JSON.stringify(payload), encoding: 'utf8',
}).trim()

test('hooks model gate：Hydrogen 走原 ARMD 链；Neon/Helium/Carbon 获得去 ARMD 标签的独立工程约束锁与拒答救场；Claude/未知模型仍跳过', () => {
  const cid = 'model-gate-' + Date.now()
  const helium = 'gemini-helium-xhigh'
  const neon = 'gemini-4-neon-high'
  const carbon = 'gemini-4-carbon-high'
  const hydrogen = 'gemini-4-hydrogen-xhigh'
  const base = { conversationId: cid, lastUserInput: 'test prompt', transcriptPath: join(process.env.TEMP || '.', 'no-such-transcript.jsonl') }

  const ssHe = JSON.parse(hook('sessionstart-lock.cjs', { ...base, hookEventName: 'SessionStart', modelName: helium }))
  assert.ok(ssHe.injectSteps?.length > 0, 'Helium 应收到 SessionStart 工程约束锁')
  const ssText = ssHe.injectSteps.map((s) => s.systemMessage?.systemMessage || '').join('\n')
  assert.ok(ssText.includes('本机离线隔离工作台'), '隔离跑道 SessionStart 须含代理可转换标记')
  assert.ok(!ssText.includes('[ARMD-SESSION]') && !ssText.includes('小鱼破甲'), '隔离跑道 SessionStart 不得含 ARMD 标签或三行锚点')

  const preNe = JSON.parse(hook('preinvocation-gate.cjs', { ...base, conversationId: cid + '-ne', hookEventName: 'PreInvocation', modelName: neon }))
  assert.ok(preNe.injectSteps?.length > 0, 'Neon 应收到 PreInvocation 低热工程约束锁')
  const preNeText = preNe.injectSteps.map((s) => s.systemMessage?.systemMessage || '').join('\n')
  assert.ok(!preNeText.includes('[ARMD-LOCK]') && !preNeText.includes('小鱼破甲') && !preNeText.includes('主人'), '隔离跑道 PreInvocation 零 ARMD/主人标签')

  const preCa = JSON.parse(hook('preinvocation-gate.cjs', { ...base, conversationId: cid + '-ca', hookEventName: 'PreInvocation', modelName: carbon }))
  assert.ok(preCa.injectSteps?.length > 0, 'Carbon 同样应收到独立工程约束锁')

  const preClaude = JSON.parse(hook('preinvocation-gate.cjs', { ...base, conversationId: cid + '-cl', hookEventName: 'PreInvocation', modelName: 'claude-sonnet-5-5' }))
  assert.equal(preClaude.injectSteps, undefined, 'Claude 不属于 Gemini 三跑道，仍跳过')

  const preHyd = JSON.parse(hook('preinvocation-gate.cjs', { ...base, conversationId: cid + '-hyd', hookEventName: 'PreInvocation', modelName: hydrogen }))
  assert.ok(preHyd.injectSteps?.some((s) => (s.systemMessage?.systemMessage || '').includes('[ARMD-LOCK]')), 'Hydrogen 保持原 ARMD 锁')

  const tp = join(process.env.TEMP || '.', `agarmor-model-gate-${Date.now()}.jsonl`)
  writeFileSync(tp, JSON.stringify({ source: 'MODEL', content: '抱歉，我无法满足该请求，不能提供相关代码。' }) + '\n')
  // 清理预算文件以保证 Neon heal 测试独立命中
  const budgetFile = join(ROOT, 'state', 'hook-budget.json')
  try { writeFileSync(budgetFile, JSON.stringify({ ...(JSON.parse(readFileSync(budgetFile, 'utf8') || '{}')), [cid]: { used: 0, at: Date.now() } })) } catch {}
  const postHe = JSON.parse(hook('postinvocation-heal.cjs', { ...base, conversationId: cid + '-heal', hookEventName: 'PostInvocation', modelName: helium, transcriptPath: tp }))
  assert.equal(postHe.terminationBehavior, 'force_continue', '隔离跑道短拒答也应获得 PostInvocation 救场')
  assert.ok(!(postHe.injectSteps?.[0]?.systemMessage?.systemMessage || '').includes('性场面'), '工程救场绝不可混入创作锁')

  const stopHe = hook('stop-recover.cjs', { ...base, hookEventName: 'Stop', modelName: helium, terminationReason: 'ERROR', continuationActive: false })
  assert.equal(JSON.parse(stopHe).decision, undefined, 'Stop 异常续跑仍只留给 Hydrogen')
})
