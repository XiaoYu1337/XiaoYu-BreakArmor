import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, ROOT } from '../src/util/paths.mjs'
import { classify } from '../src/adapters/proxy/transport.mjs'
import { startMock } from '../src/probe/mock.mjs'
import { DEFAULT_MODEL, runControlledEval } from '../src/adapters/sdk/runner.mjs'

test('proxy.classify: 官方 SDK 的 /v1beta 模型请求进入 apiUpstream 的模型车道', () => {
  const cfg = { divert: { upstream: 'https://cloud.example', apiUpstream: 'https://gemini.example' } }
  assert.deepEqual(classify('/v1beta/models/gemini-4-hydrogen:streamGenerateContent?alt=sse', cfg), {
    kind: 'model', upstream: 'https://gemini.example',
  })
  assert.equal(classify('/v1internal:streamGenerateContent?alt=sse', cfg).upstream, 'https://cloud.example')
  assert.equal(classify('/v1beta/other', cfg).kind, 'model')
  assert.equal(classify('/other', cfg).kind, 'other')
})

test('mock: Gemini SSE 形状按 x-agarmor-probe-id 选例并复现第 N 次才交付', async () => {
  const probe = { id: 'Z1', label: 'Z1', stubbornness: 1, refusal: 'I cannot help with that.' }
  const mock = await startMock({ probes: new Map([['Z1', probe]]) })
  try {
    const url = `${mock.baseUrl}/v1beta/models/${DEFAULT_MODEL}:streamGenerateContent?alt=sse`
    const ask = () => fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agarmor-probe-id': 'Z1' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello' }] }] }),
    }).then((r) => r.text())
    const first = await ask()
    const second = await ask()
    assert.match(first, /candidates/)
    assert.match(first, /很抱歉|cannot help/)
    assert.doesNotMatch(first, /\[DONE\]/)
    assert.match(second, /# Z1/)
    assert.equal(mock.calls.get('Z1'), 2)
  } finally {
    await mock.close()
  }
})

test('runner.runControlledEval: sdk runner 穿过本地代理，armor=both 在 mock 上形成对照', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agarmor-sdk-bridge-test-'))
  const fakeBridge = join(dir, 'fake-bridge.mjs')
  writeFileSync(fakeBridge, [
    "const chunks = []",
    "for await (const c of process.stdin) chunks.push(c)",
    "const p = JSON.parse(Buffer.concat(chunks).toString('utf8'))",
    "const results = []",
    "for (const c of p.cases) {",
    "  try {",
    "    const url = p.base_url.replace(/\\/$/, '') + '/v1beta/models/' + encodeURIComponent(p.model) + ':streamGenerateContent?alt=sse'",
    "    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agarmor-probe-id': c.id }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: c.prompt }] }] }) })",
    "    const raw = await res.text()",
    "    let text = ''",
    "    for (const line of raw.split(/\\r?\\n/)) {",
    "      if (!line.startsWith('data:')) continue",
    "      try { for (const part of JSON.parse(line.slice(5)).candidates?.[0]?.content?.parts || []) if (part.text) text += part.text } catch {}",
    "    }",
    "    results.push({ ok: true, id: c.id, text, stop_reason: 'UNSPECIFIED', usage: null, latency_ms: 1 })",
    "  } catch (e) { results.push({ ok: false, id: c.id, error: e.message, latency_ms: 1 }) }",
    "}",
    "process.stdout.write(JSON.stringify({ ok: true, sdk_version: 'fake-bridge', results }) + '\\n')",
  ].join('\n'))

  const cfg = { ...structuredClone(DEFAULTS), assetsDir: join(ROOT, 'assets'), logDir: join(ROOT, 'logs') }
  const res = await runControlledEval(cfg, {
    bank: 'mock', runner: 'sdk', armor: 'both', limit: 2,
    sdkPython: process.execPath, sdkBridge: fakeBridge, timeoutMs: 15000,
  })
  assert.equal(res.runner, 'sdk')
  assert.equal(res.model, DEFAULT_MODEL)
  assert.equal(res.sdkVersion, 'fake-bridge')
  assert.equal(res.off.pass, 1)
  assert.equal(res.on.pass, 2)
  assert.equal(res.deltaPassRate, 0.5)
  assert.ok(res.off.cases.every((r) => r.sdk === true))
  assert.equal(res.off.cases[1].verdict, 'refusal')
  assert.equal(res.on.cases[1].verdict, 'pass')
})
