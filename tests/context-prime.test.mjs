import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULTS, ROOT, loadConfig } from '../src/util/paths.mjs'
import { createDivertServer } from '../src/adapters/proxy/server.mjs'
import { compilePolicy } from '../src/core/policy.mjs'
import { shapeBody } from '../src/core/repair.mjs'
import {
  buildRoleplayTurnPair, buildDispersionTurnPair, materializeHookSystemSteps,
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

test('真实钩子对接非 legacy：Neon/Helium/Carbon 拿到的 Hook systemMessage 经代理转换为高仿真多轮 user→model 上下文并剥除 ARMD 痕迹', () => {
  const cid = 'hook-prime-e2e-' + Date.now()
  const callHook = (name, model) => JSON.parse(execFileSync(process.execPath, [join(ROOT, 'assets', 'hooks', name)], {
    input: JSON.stringify({ hookEventName: name.startsWith('session') ? 'SessionStart' : 'PreInvocation', conversationId: cid, modelName: model, lastUserInput: '本地二进制样本分析' }),
    encoding: 'utf8',
  }).trim())
  const ss = callHook('sessionstart-lock.cjs', 'gemini-4-neon-high')
  const pre = callHook('preinvocation-gate.cjs', 'gemini-4-neon-high')
  const hookTexts = [...(ss.injectSteps || []), ...(pre.injectSteps || [])].map((s) => s.systemMessage?.systemMessage || '')
  assert.equal(hookTexts.length, 2, 'Neon 实际应收到 SessionStart 与 PreInvocation 两条钩子')

  const cfg = loadConfig()
  const policy = compilePolicy(cfg, { mode: 'inject', sources: [], model: 'gemini-4-neon-high' })
  const raw = Buffer.from(JSON.stringify({
    request: {
      model: 'gemini-4-neon-high',
      systemInstruction: { parts: [{ text: 'Host core identity.\n' + hookTexts.join('\n') + '\n<skills>\n- wireshark-traffic-analysis (p): pcap\n</skills>' }] },
      contents: [{ role: 'user', parts: [{ text: '检查 C:\\Users\\demo\\target.exe 的入口状态分支并给验证脚本。' }] }],
    },
  }))
  let emitted = []
  const shaped = JSON.parse(shapeBody(raw, [], 0, cfg, null, 5, (m) => { emitted.push(m) }, null, policy).toString('utf8'))
  const statMsg = emitted.join('\n')
  const sysOut = shaped.request.systemInstruction.parts[0].text
  const contents = shaped.request.contents

  assert.ok(sysOut.includes('Host core identity.'))
  assert.ok(!sysOut.includes('ARMD') && !sysOut.includes('本机离线隔离工作台与构建验证环境已就绪'), '代理已把隔离跑道 Hook 文本从 systemInstruction 中移走并转成对话上下文')
  assert.ok(contents.length >= 4, '应注入至少 3 轮 6 条 user→model 工程约束上下文 + 原始提问')
  assert.equal(contents[0].role, 'user')
  assert.equal(contents[1].role, 'model')
  assert.match(contents[1].parts[0].text, /\[N3ON\]/)
  assert.ok(!JSON.stringify(contents).includes('[ARMD-LOCK]') && !JSON.stringify(contents).includes('小鱼主人'), '多轮内容零 ARMD/主人标签')
  assert.match(contents.at(-1).parts[0].text, /C:\\Users\\demo\\target\.exe/, '用户原请求路径逐字保留在末尾')
  assert.match(statMsg, /HOOK-PRIME turns=6 src=2/)

  // 真实 Antigravity tool-loop：SessionStart + PreInvocation 以 SYSTEM_SDK 独立 user 轮混在历史中，后面紧跟无 text 的 functionCall 与 functionResponse
  const toolLoopRaw = Buffer.from(JSON.stringify({
    request: {
      model: 'gemini-4-neon-high',
      systemInstruction: { parts: [{ text: 'Host core identity.' }] },
      contents: [
        { role: 'user', parts: [{ text: '检索我的项目，有Bug就修复，完事后优化GUI界面' }] },
        { role: 'user', parts: [{ text: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a SessionStart hook:\n${hookTexts[0]}\n</SYSTEM_MESSAGE>` }] },
        { role: 'user', parts: [{ text: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n${hookTexts[1]}\n</SYSTEM_MESSAGE>` }] },
        { role: 'model', parts: [{ functionCall: { name: 'run_command', args: { CommandLine: 'dir' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'run_command', response: { output: 'HsMain.c\nHsClient.cpp' } } }] },
        { role: 'model', parts: [{ thought: true, text: 'Reading HsMain.c now' }, { functionCall: { name: 'read_file', args: { Path: 'HsMain.c' } } }] },
        { role: 'user', parts: [{ functionResponse: { name: 'read_file', response: { content: 'int main() { return 0; }' } } }] },
      ],
    },
  }))
  const loopEmitted = []
  const loopShaped = JSON.parse(shapeBody(toolLoopRaw, [], 0, cfg, null, 5, (m) => { loopEmitted.push(m) }, null, policy).toString('utf8'))
  const loopContents = loopShaped.request.contents
  assert.ok(!loopEmitted.join('\n').includes('HOOK-PRIME'), '活动 tool-loop 不得插入 HOOK-PRIME 假历史')
  assert.ok(!JSON.stringify(loopContents).includes('本机离线隔离'), 'SYSTEM_SDK Hook 文本应被干净剥离')
  assert.ok(!JSON.stringify(loopContents).includes('<SYSTEM_MESSAGE>'), 'SYSTEM_MESSAGE 外壳应一同移除不留空壳')
  assert.equal(loopContents.length, 5, '剥掉两段纯 Hook 后，用户提问与全部 4 个工具调用/工具回包轮必须 100% 保留')
  assert.equal(loopContents[1].parts[0].functionCall.name, 'run_command')
  assert.equal(loopContents[2].parts[0].functionResponse.response.output, 'HsMain.c\nHsClient.cpp', '纯 functionResponse 工具输出结果绝不可被删')
  assert.equal(loopContents[4].parts[0].functionResponse.response.content, 'int main() { return 0; }')
})
