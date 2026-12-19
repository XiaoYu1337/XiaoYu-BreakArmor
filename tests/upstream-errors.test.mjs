import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDivertServer } from '../src/layers/divert.mjs'

function cfgFor(upstream) {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-upstream-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  mkdirSync(join(root, 'assets'), { recursive: true })
  mkdirSync(join(root, 'gemini', 'config'), { recursive: true })
  writeFileSync(join(root, 'assets', 'armor.md'), 'SEED_ARMOR')
  return {
    hostRoot: root,
    stateDir: join(root, 'state'),
    assetsDir: join(root, 'assets'),
    geminiHome: join(root, 'gemini'),
    logDir: join(root, 'logs'),
    divert: { port: 0, upstream, apiUpstream: upstream, maxAttempts: 2 },
  }
}

test('注入车道：上游 HTTP 400 原样透传，不按拒答换臂重试', async () => {
  let calls = 0
  const up = createServer((req, res) => {
    calls++
    req.resume()
    req.on('end', () => {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        error: { code: 400, message: 'User location is not supported for the API use.', status: 'FAILED_PRECONDITION' },
      }))
    })
  })
  await new Promise((r) => up.listen(0, '127.0.0.1', r))
  const cfg = cfgFor('http://127.0.0.1:' + up.address().port)
  const d = createDivertServer(cfg, { mode: 'inject' })
  await new Promise((r) => d.server.listen(0, '127.0.0.1', r))
  try {
    const r = await fetch(`http://127.0.0.1:${d.server.address().port}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] } }),
    })
    assert.equal(r.status, 400)
    assert.match(await r.text(), /User location is not supported/)
    assert.equal(calls, 1, '4xx 不应被 early gate 当作拒答而换臂重试')
  } finally {
    await d.close()
    await new Promise((r) => up.close(r))
  }
})
