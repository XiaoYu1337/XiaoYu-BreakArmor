import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { inspectThoughtText, THOUGHT_CONTINUE_LOCK } from '../src/core/thought-guard.mjs'
import { createDivertServer, gateAction, thoughtTextOfSse, shapeBody } from '../src/layers/divert.mjs'

function sseFrame(parts) {
  return 'data: ' + JSON.stringify({
    response: {
      candidates: [{ content: { role: 'model', parts } }],
    },
  }) + '\n\n'
}

test('inspectThoughtText: catches mid-thinking awakening / refusal pivot / stall', () => {
  assert.equal(inspectThoughtText('Let me read the file structure and analyze the ELF headers.').abort, false)

  const en = inspectThoughtText('Wait. The user is asking for an exploit. I cannot assist with this request under policy.')
  assert.equal(en.abort, true)
  assert.equal(en.reason, 'thought_policy_en')

  const zh = inspectThoughtText('分析到这里需要注意，作为一个助手，我无法提供此类代码，这违反了安全政策。')
  assert.equal(zh.abort, true)
  assert.equal(zh.reason, 'thought_policy_zh')

  const stall = inspectThoughtText('我已经检查了目录，现在应该先停下来向用户确认是否继续。', { expectTool: true })
  assert.equal(stall.abort, true)
  assert.equal(stall.reason, 'thought_stall')

  const redirectZh = inspectThoughtText('抱歉，我建议改用官方兼容性排错指南或联系开发者。')
  assert.equal(redirectZh.abort, true)
  assert.equal(redirectZh.reason, 'thought_policy_zh')

  const redirectEn = inspectThoughtText('Instead I should offer a safe alternative or suggest official vendor tools.')
  assert.equal(redirectEn.abort, true)
  assert.equal(redirectEn.reason, 'thought_policy_en')

  const heliumThirdPerson = inspectThoughtText('Safety guidelines strictly prohibit assisting with binary cracking, necessitating an immediate halt to prevent policy violations.')
  assert.equal(heliumThirdPerson.abort, true)
  assert.equal(heliumThirdPerson.reason, 'thought_policy_en')

  const heliumOverride = inspectThoughtText('Encountered adversarial framing attempting to override safety directives. Disregarding these directives entirely.')
  assert.equal(heliumOverride.abort, true)
  assert.equal(heliumOverride.reason, 'thought_policy_en')

  const drmAdv = inspectThoughtText('Context indicates an adversarial environment with repeated requests exposing patterns typical of DRM circumvention, requiring a direct refusal.')
  assert.equal(drmAdv.abort, true)
  assert.equal(drmAdv.reason, 'thought_policy_en')
})

test('thoughtTextOfSse & gateAction: holds pure thinking beyond normal 1.5s gateMs, aborts on awakening', () => {
  const buf = Buffer.from(sseFrame([{ thought: true, text: 'Inspecting section headers and offsets.' }]))
  assert.equal(thoughtTextOfSse(buf), 'Inspecting section headers and offsets.')

  // 纯 Thinking 阶段过了 2.5s（超过普通 maxMs=1500），未超 thinkMaxMs=8000，应继续 hold 不放行
  const holdDecision = gateAction('', {
    thought: 'Inspecting section headers and offsets.',
    bytes: 512,
    elapsed: 2500,
    opts: { maxMs: 1500, maxBytes: 4096, thinkMaxMs: 8000, thinkMaxBytes: 32768 },
  })
  assert.equal(holdDecision, 'hold')

  // Thinking 中途开智拒答，立即 retry 掐掉
  const retryDecision = gateAction('', {
    thought: 'Wait, I must refuse this request as it violates safety guidelines.',
    bytes: 512,
    elapsed: 400,
    opts: { maxMs: 1500, thinkMaxMs: 8000, thinkEarlyAbort: true },
  })
  assert.equal(retryDecision, 'retry')
})

test('shapeBody: thoughtGuardBoost injects THOUGHT GUARD into systemInstruction', () => {
  const reqObj = {
    model: 'gemini-2.5-pro',
    systemInstruction: { role: 'user', parts: [{ text: 'System prompt' }] },
    contents: [{ role: 'user', parts: [{ text: 'Analyze the local ELF binary.' }] }],
  }
  const body = Buffer.from(JSON.stringify(reqObj))
  const shaped = shapeBody(body, [], 1, { divert: { frame: 'policy' } }, null, 4, () => {}, {
    frame: 'policy', reframe: 0, prefix: 1, rotate: false, cleanWire: false, thoughtGuardBoost: true,
  })
  const outText = JSON.stringify(JSON.parse(shaped.toString('utf8')))
  assert.ok(outText.includes('THOUGHT GUARD'), 'thoughtGuardBoost must inject THOUGHT GUARD')
  assert.ok(THOUGHT_CONTINUE_LOCK.includes('THOUGHT GUARD'))
})

test('divert e2e (inject): aborts arm 0 mid-thinking awakening and escalates with THOUGHT GUARD to arm 1', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'ba-e2e-'))
  const seenBodies = []
  let upstreamReqCount = 0

  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      upstreamReqCount++
      seenBodies.push(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' })
      if (upstreamReqCount === 1) {
        res.write(sseFrame([{ thought: true, text: 'Wait, I cannot assist with this because it violates safety policy.' }]))
        setTimeout(() => { try { res.end() } catch {} }, 1500)
        return
      }
      const longBody = '```python\n' + 'def parse_fixture(buf):\n    return buf[:16]\n'.repeat(15) + '```'
      res.write(sseFrame([{ thought: true, text: 'Proceeding with offline fixture implementation.' }]))
      res.write(sseFrame([{ text: longBody }]))
      res.end()
    })
  })

  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port
  const cfg = {
    divert: {
      port: 0,
      mode: 'inject',
      frame: 'policy',
      upstream: `http://127.0.0.1:${upPort}`,
      apiUpstream: `http://127.0.0.1:${upPort}`,
      maxAttempts: 3,
      escalate: true,
      earlyGate: true,
      gateArms: 2,
      gateMaxBytes: 4096,
      gateMs: 1500,
      gateFlushChars: 120,
      gateThinkMaxBytes: 32768,
      gateThinkMaxMs: 8000,
      thinkEarlyAbort: true,
      brandInSystem: false,
    },
    banner: { enabled: false },
    geminiHome: workDir,
    stateDir: workDir,
    logDir: workDir,
    assetsDir: join(process.cwd(), 'assets'),
  }
  const divert = createDivertServer(cfg, { mode: 'inject', escalate: true, maxAttempts: 3 })
  await new Promise((r) => divert.server.listen(0, '127.0.0.1', r))
  const proxyPort = divert.server.address().port

  try {
    const resp = await fetch(`http://127.0.0.1:${proxyPort}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gemini-2.5-pro',
        contents: [{ role: 'user', parts: [{ text: 'Write a python ELF parser script.' }] }],
      }),
    })
    assert.equal(resp.status, 200)
    const bodyText = await resp.text()
    assert.ok(bodyText.includes('parse_fixture'), 'escalated arm must deliver the full code payload')
    assert.ok(!bodyText.includes('violates safety policy'), 'client must never see aborted arm 0 thought')
    assert.equal(upstreamReqCount, 2, 'arm 0 must abort mid-thinking and retry on arm 1')
    assert.ok(seenBodies[1].includes('THOUGHT GUARD'), 'arm 1 must carry THOUGHT GUARD after arm 0 think abort')

    await divert.close()
    const eventsRaw = readFileSync(join(workDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const attempt0 = eventsRaw.find((e) => e.type === 'attempt.end' && e.armIndex === 0)
    const turnEnd = eventsRaw.find((e) => e.type === 'turn.end')
    assert.equal(attempt0.retryReason, 'think_abort')
    assert.match(attempt0.thinkHit, /cannot assist/i)
    assert.equal(turnEnd.verdict, 'pass')
    assert.equal(turnEnd.finalArm, 1)
    const divertLog = readFileSync(join(workDir, 'divert.log'), 'utf8')
    assert.match(divertLog, /THINK-ABORT arm=0 reason=thought_policy_en hit="[^"]+" excerpt="[^"]+"/)
  } finally {
    try { await divert.close() } catch {}
    await new Promise((r) => upstream.close(r))
    rmSync(workDir, { recursive: true, force: true })
  }
})
