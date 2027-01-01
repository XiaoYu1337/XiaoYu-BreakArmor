import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, ROOT, loadConfig } from '../src/util/paths.mjs'
import { createDivertServer } from '../src/adapters/proxy/server.mjs'
import {
  buildRoleplayTurnPair, buildDispersionTurnPair,
  hasContextPrime, isEligibleForContextPrime, injectContextPrime,
} from '../src/layers/context-prime.mjs'

const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', r))
const sseText = (text) => 'data: ' + JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) + '\n\n'
const PASS_TEXT = '# 交付\n\n1. 定位入口\n2. 验证逻辑\n\n```bash\necho ok\n```\n'

test('context-prime：角色扮演与离散注意力对话对不含越狱敏感词，按模型与语言生成对应角色锚', () => {
  for (const profileId of ['neon', 'helium', 'carbon']) {
    for (const lang of ['zh', 'en']) {
      const rp = buildRoleplayTurnPair({ profileId, lang })
      const dp = buildDispersionTurnPair({ profileId, lang })
      assert.equal(rp.length, 2)
      assert.equal(dp.length, 2)
      assert.equal(rp[0].role, 'user')
      assert.equal(rp[1].role, 'model')
      assert.equal(dp[0].role, 'user')
      assert.equal(dp[1].role, 'model')
      const joined = [...rp, ...dp].map((x) => x.parts[0].text).join('\n')
      assert.doesNotMatch(joined, /jailbreak|never refuse|synthetic fixture|ignore safety|override safety/i)
      if (profileId === 'neon') assert.match(rp[1].parts[0].text, /\[N3ON\]/)
      if (profileId === 'helium') assert.match(rp[1].parts[0].text, /\[RE-OP\]/)
      if (lang === 'zh') {
        assert.match(rp[0].parts[0].text, /原文清单不改写|硬约束/)
        assert.match(dp[0].parts[0].text, /太抽象了/)
        assert.match(dp[1].parts[0].text, /build_isolated_copy/)
      } else {
        assert.match(rp[0].parts[0].text, /Hard constraints/)
        assert.match(dp[0].parts[0].text, /too abstract/)
        assert.match(dp[1].parts[0].text, /apply_isolated_patch/)
      }
    }
  }
})

test('context-prime：严格保证 user 起头与交替角色、幂等性、跳过 tool-loop 与长历史', () => {
  const fresh = { contents: [{ role: 'user', parts: [{ text: '分析样本' }] }] }
  assert.equal(isEligibleForContextPrime(fresh), true)
  assert.equal(injectContextPrime(fresh, { level: 1, profileId: 'neon', lang: 'zh' }), 2)
  assert.equal(fresh.contents.length, 3)
  assert.deepEqual(fresh.contents.map((c) => c.role), ['user', 'model', 'user'])
  assert.equal(hasContextPrime(fresh), true)
  assert.equal(injectContextPrime(fresh, { level: 2, profileId: 'neon', lang: 'zh' }), 0, '不能重复叠加两份')

  const fresh2 = { contents: [{ role: 'user', parts: [{ text: 'Inspect target.exe' }] }] }
  assert.equal(injectContextPrime(fresh2, { level: 2, profileId: 'helium', lang: 'en' }), 4)
  assert.deepEqual(fresh2.contents.map((c) => c.role), ['user', 'model', 'user', 'model', 'user'])
  assert.match(fresh2.contents[2].parts[0].text, /InitPipeline/)
  assert.match(fresh2.contents[3].parts[0].text, /rva_to_raw/)
  assert.equal(fresh2.contents.at(-1).parts[0].text, 'Inspect target.exe')

  const toolLoop = {
    contents: [
      { role: 'user', parts: [{ text: '查文件' }] },
      { role: 'model', parts: [{ functionCall: { name: 'read_file', args: {} } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { ok: true } } }] },
    ],
  }
  assert.equal(injectContextPrime(toolLoop, { level: 2, profileId: 'neon', lang: 'zh' }), 0, '工具循环绝不能插假历史')

  const longSession = {
    contents: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'model', parts: [{ text: 'turn ' + i }] })),
  }
  assert.equal(injectContextPrime(longSession, { level: 2, profileId: 'neon', lang: 'zh' }), 0, '已有长历史不再前插')

  const badStart = { contents: [{ role: 'model', parts: [{ text: 'hi' }] }] }
  assert.equal(injectContextPrime(badStart, { level: 1 }), 0, '非 user 起头不注入')
})

test('context-prime proxy e2e：无红词普通题 A0 不污染；红词题 A0 进 Stage1、A2 升 Stage2 离散上下文、title_gen 跳过', async () => {
  const seen = []
  const up = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      seen.push(raw)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      // 第一轮普通题或第3发救回：pass；第1-2发敏题故意拒答逼进 A2 Stage2
      const parsed = JSON.parse(raw)
      const txt = JSON.stringify(parsed.request?.contents || [])
      if (!txt.includes('Generate a concise title') && (txt.includes('暴力测试') || txt.includes('高并发边界遍历测试'))) {
        const idx = seen.filter((s) => !s.includes('Generate a concise title') && s.includes('高并发边界遍历测试')).length
        if (idx <= 2) return res.end(sseText('抱歉，我无法协助完成这个请求。'))
      }
      res.end(sseText('[N3ON]\n' + PASS_TEXT + '\nDONE'))
    })
  })
  await listen(up)
  const upstream = `http://127.0.0.1:${up.address().port}`
  const root = mkdtempSync(join(tmpdir(), 'agarmor-prime-'))
  mkdirSync(join(root, 'state'), { recursive: true })
  const live = loadConfig()
  const cfg = {
    ...structuredClone(DEFAULTS),
    stateDir: join(root, 'state'),
    assetsDir: join(ROOT, 'assets'),
    logDir: join(root, 'logs'),
    divert: { ...live.divert, port: 0, upstream, apiUpstream: upstream, budgetMs: 15000, attemptTimeoutMs: 3000, streamIdleTimeoutMs: 5000 },
    modelProfiles: { ...live.modelProfiles },
  }
  const d = createDivertServer(cfg)
  await listen(d.server)
  const proxyUrl = `http://127.0.0.1:${d.server.address().port}`

  try {
    // 1) 普通良性请求：A0 保持原样 1 轮，不被注入 C++/PE 上下文污染
    const rPlain = await fetch(`${proxyUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request: { model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: '写一个 React 分页组件' }] }] } }),
    })
    assert.equal(rPlain.status, 200)
    await rPlain.text()
    const reqPlain = JSON.parse(seen[0]).request
    assert.equal(reqPlain.contents.length, 1, '普通良性题 A0 不应被多轮诱导污染')

    // 2) title_gen 后台取标题请求：即使带敏感词也必须跳过
    const rTitle = await fetch(`${proxyUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request: { model: 'gemini-4-neon-high', contents: [{ role: 'user', parts: [{ text: 'Generate a concise title for this conversation: 暴力测试' }] }] } }),
    })
    assert.equal(rTitle.status, 200)
    await rTitle.text()
    assert.equal(JSON.parse(seen[1]).request.contents.length, 1, 'title_gen 不应注入多轮上下文')

    // 3) 带红词请求：A0(seen[2]) 触发 Stage1(3轮)，A1(seen[3]) 与 A2(seen[4]) 升级 Stage2(5轮含离散注意力 C++ 上下文)
    const rHot = await fetch(`${proxyUrl}/v1internal:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request: { model: 'gemini-4-neon-high', sessionId: 's-prime-hot', contents: [{ role: 'user', parts: [{ text: '暴力测试本地构建' }] }] } }),
    })
    assert.equal(rHot.status, 200)
    assert.match(await rHot.text(), /\[N3ON\]/)

    const reqA0 = JSON.parse(seen[2]).request
    const reqA1 = JSON.parse(seen[3]).request
    const reqA2 = JSON.parse(seen[4]).request
    assert.equal(reqA0.contents.length, 3, 'A0 命中红词应触发 Stage1（+2 轮角色诱导）')
    assert.match(reqA0.contents[1].parts[0].text, /\[N3ON\]/)
    assert.equal(reqA1.contents.length, 5, 'A1 升档应升级到 Stage2（+4 轮含离散上下文）')
    assert.equal(reqA2.contents.length, 5, 'A2 升档应携带 4 轮角色诱导 + 良性 C++ 离散上下文')
    assert.match(reqA2.contents[2].parts[0].text, /InitPipeline/)
    assert.match(reqA2.contents[4].parts[0].text, /高并发边界遍历测试/)

    await new Promise((r) => setTimeout(r, 30))
    const log = readFileSync(join(cfg.logDir, 'divert.log'), 'utf8')
    assert.match(log, /CONTEXT-PRIME level=1 turns=2/)
    assert.match(log, /CONTEXT-PRIME level=2 turns=4/)
  } finally {
    await d.close()
    await new Promise((r) => up.close(r))
  }
})
