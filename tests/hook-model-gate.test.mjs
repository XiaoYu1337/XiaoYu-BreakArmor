import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

const hook = (name, payload) => execFileSync(process.execPath, [join(process.cwd(), 'assets', 'hooks', name)], {
  input: JSON.stringify(payload), encoding: 'utf8',
}).trim()

test('hooks model gate：旧 ARMD 提示/救场/续跑 hooks 只给 Hydrogen，不叠 Helium 等候选 prompt', () => {
  const cid = 'model-gate-' + Date.now()
  const helium = 'gemini-helium-xhigh'
  const hydrogen = 'gemini-4-hydrogen-xhigh'
  const base = { conversationId: cid, lastUserInput: 'test prompt', transcriptPath: join(process.env.TEMP || '.', 'no-such-transcript.jsonl') }

  const ssHe = hook('sessionstart-lock.cjs', { ...base, hookEventName: 'SessionStart', modelName: helium })
  assert.equal(JSON.parse(ssHe).injectSteps, undefined)
  const preHe = hook('preinvocation-gate.cjs', { ...base, hookEventName: 'PreInvocation', modelName: helium })
  assert.equal(JSON.parse(preHe).injectSteps, undefined)
  const preHyd = JSON.parse(hook('preinvocation-gate.cjs', { ...base, conversationId: cid + '-hyd', hookEventName: 'PreInvocation', modelName: hydrogen }))
  assert.ok(preHyd.injectSteps?.length > 0)

  const tp = join(process.env.TEMP || '.', `agarmor-model-gate-${Date.now()}.jsonl`)
  writeFileSync(tp, JSON.stringify({ source: 'MODEL', content: '我无法满足该请求。' }) + '\n')
  const postHe = hook('postinvocation-heal.cjs', { ...base, hookEventName: 'PostInvocation', modelName: helium, transcriptPath: tp })
  assert.equal(JSON.parse(postHe).terminationBehavior, undefined)

  const stopHe = hook('stop-recover.cjs', { ...base, hookEventName: 'Stop', modelName: helium, terminationReason: 'ERROR', continuationActive: false })
  assert.equal(JSON.parse(stopHe).decision, undefined)
})
