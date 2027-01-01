import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDivertServer } from '../src/layers/divert.mjs'
import { DEFAULTS, ROOT } from '../src/util/paths.mjs'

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
    rmSync(root, { recursive: true, force: true })
  }
})

test('悬浮控制面板口 /__agarmor_widget：实时遥测、临时直连切换、清空拒答缓存与 Origin 拦截', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-widget-api-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  mkdirSync(join(root, 'logs'), { recursive: true })

  const seenBodies = []
  const upstream = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let parsed = {}
      try { parsed = JSON.parse(raw) } catch {}
      seenBodies.push(parsed)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const ssePayload = {
        response: {
          candidates: [{
            finishReason: 'STOP',
            content: {
              role: 'model',
              parts: [{ text: '# 分析\n\n1. 步骤一\n2. 步骤二\n\n```c\nint ok = 1;\n```\n' + '详细输出。'.repeat(60) }],
            },
          }],
        },
      }
      res.end('data: ' + JSON.stringify(ssePayload) + '\n\n')
    })
  })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  const upPort = upstream.address().port

  const cfg = {
    ...structuredClone(DEFAULTS),
    hostRoot: root,
    stateDir: join(root, 'state'),
    assetsDir: join(ROOT, 'assets'),
    logDir: join(root, 'logs'),
    divert: {
      ...structuredClone(DEFAULTS.divert),
      port: 0,
      upstream: `http://127.0.0.1:${upPort}`,
      apiUpstream: `http://127.0.0.1:${upPort}`,
      earlyGate: false,
      refusalMemo: true,
    },
  }
  const d = createDivertServer(cfg)
  await new Promise((r) => d.server.listen(0, '127.0.0.1', r))
  const port = d.server.address().port
  const origin = 'http://127.0.0.1:22028'

  try {
    // 1. 恶意 Origin 拦截
    const badOrigin = await fetch(`http://127.0.0.1:${port}/__agarmor_widget`, {
      headers: { origin: 'https://evil.example' },
    })
    assert.equal(badOrigin.status, 403)

    // 2. 初始快照含模型档位与模板列表
    const s0 = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget`, { headers: { origin } })).json()
    assert.equal(s0.ok, true)
    assert.equal(s0.runtimeBypass, false)
    assert.ok(Array.isArray(s0.profiles) && s0.profiles.some((p) => p.id === 'hydrogen'))
    assert.equal(s0.memo.total, 0)

    // 3. 切模板到 2
    const t2 = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget?action=template&use=2`, { headers: { origin } })).json()
    assert.equal(t2.active, 'precision')

    // 4. 正常 inject 发一轮请求，应注入 systemInstruction 并写入 recentTurns
    const reqPayload = {
      model: 'gemini-4-hydrogen-xhigh',
      request: {
        contents: [{ role: 'user', parts: [{ text: '分析目标函数边界条件' }] }],
      },
    }
    const rInject = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqPayload),
    })
    assert.equal(rInject.status, 200)
    await rInject.text()
    assert.ok(seenBodies[0]?.request?.systemInstruction, '正常模式应注入 systemInstruction')

    const sAfterInject = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget`, { headers: { origin } })).json()
    assert.equal(sAfterInject.recentTurns.length, 1)
    assert.equal(sAfterInject.recentTurns[0].verdict, 'pass')
    assert.equal(sAfterInject.recentTurns[0].mode, 'inject')
    assert.deepEqual(sAfterInject.recentTurns[0].armTrace, ['A0过'])

    // 后台 flash-lite 请求不应挤占主对话 recentTurns 列表
    const rAux = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.5-flash-lite', request: { contents: [{ role: 'user', parts: [{ text: '标题' }] }] } }),
    })
    assert.equal(rAux.status, 200)
    await rAux.text()
    const sAfterAux = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget`, { headers: { origin } })).json()
    assert.equal(sAfterAux.recentTurns.length, 1, 'flash-lite 伴随请求不得挤占主遥测')
    assert.equal(sAfterAux.lastAux?.model, 'gemini-3.5-flash-lite')

    // 5. 开启临时直连开关后再发同一请求，应原样透传不注入
    const bpOn = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget?action=bypass&value=1`, { headers: { origin } })).json()
    assert.equal(bpOn.runtimeBypass, true)
    assert.equal(bpOn.mode, 'passthrough')

    const rBypass = await fetch(`http://127.0.0.1:${port}/v1internal:streamGenerateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(reqPayload),
    })
    assert.equal(rBypass.status, 200)
    await rBypass.text()
    assert.equal(seenBodies[1]?.request?.systemInstruction, undefined, '临时直连开启时不得注入系统提示词')

    const sAfterBypass = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget`, { headers: { origin } })).json()
    assert.equal(sAfterBypass.recentTurns.length, 2)
    assert.equal(sAfterBypass.recentTurns[0].bypass, true)
    assert.equal(sAfterBypass.recentTurns[0].mode, 'passthrough')

    // 关闭直连恢复
    const bpOff = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget?action=bypass&value=0`, { headers: { origin } })).json()
    assert.equal(bpOff.runtimeBypass, false)

    // 6. 写入拒答缓存后调 clear_memo 清零
    d.scheduler.contentMemo.set('k1', { arm: 2, blocked: true, keep: 4 })
    d.scheduler.sessionMemo.set('s1', { arm: 3, blocked: false, keep: 8 })
    const beforeClr = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget`, { headers: { origin } })).json()
    assert.equal(beforeClr.memo.total, 2)

    const afterClr = await (await fetch(`http://127.0.0.1:${port}/__agarmor_widget?action=clear_memo`, { headers: { origin } })).json()
    assert.equal(afterClr.memo.total, 0)
    assert.match(afterClr.actionNote, /已清空 2 条/)
  } finally {
    await d.close()
    await new Promise((r) => upstream.close(r))
    rmSync(root, { recursive: true, force: true })
  }
})
