import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDivertServer } from '../src/layers/divert.mjs'

test('模板控制口：只认本地 Hub Origin，可读可切，并带 CORS 回源头', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-tpl-api-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  const cfg = {
    hostRoot: root,
    stateDir: join(root, 'state'),
    assetsDir: join(process.cwd(), 'assets'),
    logDir: join(root, 'logs'),
    divert: { port: 0, upstream: 'http://127.0.0.1:9', apiUpstream: 'http://127.0.0.1:9' },
  }
  const d = createDivertServer(cfg, { mode: 'passthrough' })
  await new Promise((r) => d.server.listen(0, '127.0.0.1', r))
  const port = d.server.address().port
  const origin = 'http://127.0.0.1:22028'
  try {
    const r0 = await fetch(`http://127.0.0.1:${port}/__agarmor_template`, { headers: { origin } })
    assert.equal(r0.status, 200)
    assert.equal(r0.headers.get('access-control-allow-origin'), origin)
    const j0 = await r0.json()
    assert.equal(j0.ok, true)
    assert.equal(j0.active, 'default')
    assert.equal(j0.templates.length, 2)

    const r1 = await fetch(`http://127.0.0.1:${port}/__agarmor_template?use=2`, { headers: { origin } })
    assert.equal(r1.status, 200)
    const j1 = await r1.json()
    assert.equal(j1.active, 'precision')
    assert.equal(j1.index, 2)
    const saved = JSON.parse(readFileSync(join(cfg.stateDir, 'prompt-template.json'), 'utf8'))
    assert.equal(saved.active, 'precision')

    const bad = await fetch(`http://127.0.0.1:${port}/__agarmor_template?use=1`, {
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(bad.status, 403)
    const badId = await fetch(`http://127.0.0.1:${port}/__agarmor_template?use=missing`, { headers: { origin } })
    assert.equal(badId.status, 400)
  } finally {
    await d.close()
  }
})
