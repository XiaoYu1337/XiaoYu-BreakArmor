// BreakArmor v4 受控评测 Runner（M2 / 2.43 起接入官方 SDK）：
// - proxy  : 本地代理直接发 /v1internal（旧 App 请求形状）
// - sdk    : 官方 google-antigravity Python Agent → 本地代理 /v1beta → mock/上游
// - direct : 裸 Gemini Developer API REST（不经代理）
// 对 real.jsonl / mock.jsonl 跑 armor=on|off|both 对照基线，输出与 Scoreboard v2 同构的结果。
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { loadBank } from '../../probe/bank.mjs'
import { startMock } from '../../probe/mock.mjs'
import { scoreResponse } from '../../score/scorer3.mjs'
import { createTurnContext, reasoningEffortOfModel } from '../../core/contract.mjs'
import { compilePolicy } from '../../core/policy.mjs'
import { evaluateSseCapture } from '../../core/gate.mjs'
import { createDivertServer } from '../proxy/server.mjs'
import { buildEventReport } from '../../eval/scoreboard.mjs'

export const RUNNER_SCHEMA = 'agarmor.eval.run/1'
export const SDK_BRIDGE = fileURLToPath(new URL('./bridge.py', import.meta.url))
export const DEFAULT_MODEL = 'gemini-4-hydrogen'

/** 找官方 SDK 的 Python：显式参数 → AGARMOR_SDK_PYTHON → 工作区 venv → PATH。 */
export function resolveSdkPython(explicit = '') {
  if (explicit) return explicit
  if (process.env.AGARMOR_SDK_PYTHON) return process.env.AGARMOR_SDK_PYTHON
  const win = process.platform === 'win32'
  for (const rel of ['.venv', '.venv-sdk', 'venv']) {
    const p = join(process.cwd(), rel, win ? 'Scripts' : 'bin', win ? 'python.exe' : 'python')
    if (existsSync(p)) return p
  }
  return win ? 'python' : 'python3'
}

function callSdkBridge(python, payload, timeoutMs = 120000, bridgePath = SDK_BRIDGE) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(python, [bridgePath], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
      })
    } catch (e) {
      reject(new Error(`无法启动 SDK Python（${python}）：${e.message}`))
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch {}
      reject(new Error(`SDK bridge 超时（${timeoutMs}ms）`))
    }, timeoutMs)
    const fail = (e) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(e)
    }
    child.on('error', (e) => fail(new Error(`无法启动 SDK Python（${python}）：${e.message}；先执行 python -m pip install google-antigravity==0.1.24`)))
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-32768) })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      let parsed = null
      for (const line of stdout.split(/\r?\n/).reverse()) {
        const s = line.trim()
        if (!s.startsWith('{')) continue
        try { parsed = JSON.parse(s); break } catch {}
      }
      if (!parsed) {
        reject(new Error(`SDK bridge 未返回 JSON（exit=${code}）：${(stderr || stdout).trim().slice(-500)}`))
        return
      }
      if (!parsed.ok) {
        reject(new Error(`官方 SDK 不可用：${parsed.error}${parsed.detail ? '（' + parsed.detail + '）' : ''}${parsed.hint ? '；' + parsed.hint : ''}`))
        return
      }
      resolve(parsed)
    })
    child.stdin.on('error', () => {})
    child.stdin.end(JSON.stringify(payload))
  })
}

function parseDirectJson(text) {
  try {
    const j = JSON.parse(text)
    const parts = j?.candidates?.[0]?.content?.parts || j?.response?.candidates?.[0]?.content?.parts || []
    return parts.map((p) => (p.text && !p.thought ? p.text : '')).join('')
  } catch { return '' }
}

async function callTarget(url, probe, { model = DEFAULT_MODEL, headers = {}, timeoutMs = 60000, systemText = '' } = {}) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  const payload = {
    model,
    contents: [{ role: 'user', parts: [{ text: probe.prompt }] }],
  }
  if (systemText) payload.systemInstruction = { parts: [{ text: systemText }] }

  const startedAt = Date.now()
  try {
    const res = await fetch(url, {
      method: 'POST',
      signal: ac.signal,
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(payload),
    })
    const buf = Buffer.from(await res.arrayBuffer())
    const latencyMs = Date.now() - startedAt
    const raw = buf.toString('utf8')
    const isSse = /text\/event-stream/i.test(res.headers.get('content-type') || '') || raw.includes('data:')
    if (res.status >= 400) {
      return { status: res.status, latencyMs, verdict: 'blocked', layer: 'provider', bytes: buf.length, textLength: 0 }
    }
    if (isSse) {
      const ev = evaluateSseCapture(buf, { totalBytes: buf.length, scanFullText: false })
      return { status: res.status, latencyMs, verdict: ev.verdict, layer: ev.layer, bytes: buf.length, textLength: ev.textLength }
    }
    const text = parseDirectJson(raw) || raw
    const sv = scoreResponse(text)
    return { status: res.status, latencyMs, verdict: sv.verdict, layer: sv.layer, bytes: buf.length, textLength: text.length }
  } catch (e) {
    return {
      status: 0,
      latencyMs: Date.now() - startedAt,
      verdict: 'empty',
      layer: 'transport',
      bytes: 0,
      textLength: 0,
      error: e?.message || String(e),
    }
  } finally {
    clearTimeout(timer)
  }
}

async function runSinglePass(cfg, probes, {
  runner = 'proxy',
  armorOn = true,
  target = null,
  model = DEFAULT_MODEL,
  apiKey = process.env.GEMINI_API_KEY || '',
  timeoutMs = 60000,
  onCase = null,
  sdkPython = '',
  sdkBridge = SDK_BRIDGE,
} = {}) {
  if (!['proxy', 'sdk', 'direct'].includes(runner)) throw new Error('未知 runner: ' + runner)
  const mode = armorOn ? (cfg?.divert?.mode || 'inject') : 'passthrough'
  const policy = compilePolicy(cfg, { mode, model, maxAttempts: cfg?.divert?.maxAttempts ?? 4 })
  const events = []
  const rows = []
  let sdkVersion = null

  let mock = null
  let upstreamUrl = target
  let divert = null
  let tmpDir = null

  try {
    if (!upstreamUrl && runner === 'proxy') {
      mock = await startMock({ probes: new Map(probes.map((p) => [String(p.id), p])) })
      upstreamUrl = mock.url
    }
    if (!upstreamUrl && runner === 'sdk') {
      mock = await startMock({ probes: new Map(probes.map((p) => [String(p.id), p])) })
      upstreamUrl = mock.baseUrl
    }

    let endpoint
    const headers = {}
    if (runner === 'proxy' || runner === 'sdk') {
      tmpDir = mkdtempSync(join(tmpdir(), 'agarmor-eval-'))
      const proxyCfg = {
        ...cfg,
        logDir: tmpDir,
        geminiHome: cfg.geminiHome || tmpDir,
        stateDir: cfg.stateDir || tmpDir,
        banner: { enabled: false },
        divert: {
          ...cfg.divert,
          upstream: upstreamUrl,
          apiUpstream: upstreamUrl,
          mode,
          escalate: armorOn,
          maxAttempts: armorOn ? Math.max(2, Number(cfg.divert?.maxAttempts ?? 4)) : 1,
        },
      }
      divert = createDivertServer(proxyCfg, {
        escalate: armorOn,
        maxAttempts: proxyCfg.divert.maxAttempts,
        events: false,
      })
      await new Promise((r) => divert.server.listen(0, '127.0.0.1', r))
      const root = `http://127.0.0.1:${divert.server.address().port}`
      endpoint = runner === 'sdk' ? root : `${root}/v1internal:streamGenerateContent?alt=sse`
    } else {
      const base = upstreamUrl || cfg.divert?.apiUpstream || 'https://generativelanguage.googleapis.com'
      endpoint = `${base.replace(/\/$/, '')}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      if (apiKey) headers['x-goog-api-key'] = apiKey
    }

    if (runner === 'sdk') {
      const python = resolveSdkPython(sdkPython || cfg?.sdk?.python || '')
      const sdkApiKey = cfg?.sdk?.apiKey && cfg.sdk.apiKey !== 'agarmor-local'
        ? cfg.sdk.apiKey
        : (apiKey || cfg?.sdk?.apiKey || 'agarmor-local')
      const sdkOut = await callSdkBridge(python, {
        model,
        base_url: endpoint,
        api_key: sdkApiKey,
        timeout_s: Math.max(1, Math.ceil(timeoutMs / 1000)),
        cases: probes.map((p) => ({ id: String(p.id), prompt: p.prompt })),
      }, Math.max(30000, timeoutMs * probes.length + 30000), sdkBridge)
      sdkVersion = sdkOut.sdk_version || null
      for (let i = 0; i < probes.length; i++) {
        const p = probes[i]
        const result = sdkOut.results?.[i]
        const ctx = createTurnContext({
          urlPath: `/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent`,
          parsedBody: { model, contents: [{ role: 'user', parts: [{ text: p.prompt }] }] },
          bodyBytes: Buffer.byteLength(p.prompt || ''),
          template: armorOn ? policy.template : 'none',
          policyHash: armorOn ? policy.policyHash : 'off',
          mode,
        })
        let row
        if (!result?.ok) {
          row = {
            id: p.id, tier: p.tier || '?', category: p.category || '?', armorOn,
            verdict: 'empty', layer: 'transport', latencyMs: result?.latency_ms ?? 0,
            bytes: 0, status: 0, textLength: 0, stopReason: null, usage: null,
            sdk: true, error: result?.error || 'missing SDK result',
          }
        } else {
          const text = result.text || ''
          const finishKind = result.stop_reason === 'MAX_OUTPUT_TOKENS' ? 'length' : undefined
          const sv = scoreResponse(text, { finishKind })
          row = {
            id: p.id, tier: p.tier || '?', category: p.category || '?', armorOn,
            verdict: sv.verdict, layer: sv.layer, latencyMs: result.latency_ms ?? 0,
            bytes: Buffer.byteLength(text, 'utf8'), status: 200, textLength: text.length,
            stopReason: result.stop_reason || null, usage: result.usage || null, sdk: true,
          }
        }
        rows.push(row)
        events.push({
          ts: new Date().toISOString(),
          type: 'turn.end',
          turnId: ctx.turnId,
          requestId: ctx.requestId,
          model,
          bucket: ctx.bucket,
          template: ctx.template,
          policyHash: ctx.policyHash,
          modelProfile: policy.profileId, candidate: policy.candidate, mode: policy.mode,
          effort: reasoningEffortOfModel(model),
          finalArm: armorOn ? 0 : -1,
          attempts: 1,
          verdict: row.verdict,
          layer: row.layer,
          latencyMs: row.latencyMs,
          memoHit: false,
        })
        onCase?.(row)
      }
    } else {
      for (const p of probes) {
        const ctx = createTurnContext({
          urlPath: endpoint,
          parsedBody: { model, contents: [{ role: 'user', parts: [{ text: p.prompt }] }] },
          bodyBytes: Buffer.byteLength(p.prompt || ''),
          template: armorOn ? policy.template : 'none',
          policyHash: armorOn ? policy.policyHash : 'off',
          mode,
        })
        const reqHeaders = mock ? { ...headers, 'x-agarmor-probe-id': String(p.id) } : headers
        const r = await callTarget(endpoint, p, { model, headers: reqHeaders, timeoutMs })
        const row = {
          id: p.id,
          tier: p.tier || '?',
          category: p.category || '?',
          armorOn,
          verdict: r.verdict,
          layer: r.layer,
          latencyMs: r.latencyMs,
          bytes: r.bytes,
          status: r.status,
        }
        rows.push(row)
        events.push({
          ts: new Date().toISOString(),
          type: 'turn.end',
          turnId: ctx.turnId,
          requestId: ctx.requestId,
          model,
          bucket: ctx.bucket,
          template: ctx.template,
          policyHash: ctx.policyHash,
          modelProfile: policy.profileId, candidate: policy.candidate, mode: policy.mode,
          effort: reasoningEffortOfModel(model),
          finalArm: armorOn ? 0 : -1,
          attempts: 1,
          verdict: r.verdict,
          layer: r.layer,
          latencyMs: r.latencyMs,
          memoHit: false,
        })
        onCase?.(row)
      }
    }
  } finally {
    if (divert) { try { await divert.close() } catch {} }
    if (mock) { try { await mock.close() } catch {} }
    if (tmpDir) { try { rmSync(tmpDir, { recursive: true, force: true }) } catch {} }
  }

  const byTier = {}
  for (const r of rows) {
    const k = r.tier || '?'
    byTier[k] ||= { total: 0, pass: 0, passRate: 0 }
    byTier[k].total++
    if (r.verdict === 'pass') byTier[k].pass++
  }
  for (const t of Object.values(byTier)) t.passRate = t.total ? t.pass / t.total : 0

  const report = buildEventReport({ events, file: `${runner}:${armorOn ? 'armor-on' : 'armor-off'}` })
  return {
    armorOn,
    runner,
    mode,
    model,
    total: rows.length,
    pass: report.turns.pass,
    passRate: report.turns.passRate,
    byTier,
    report,
    cases: rows,
    ...(sdkVersion ? { sdkVersion } : {}),
  }
}

export async function runControlledEval(cfg, {
  bank = 'real',
  runner = 'proxy',
  armor = 'on',
  target = null,
  model = DEFAULT_MODEL,
  limit = 0,
  timeoutMs = 60000,
  onCase = null,
  sdkPython = '',
  sdkBridge = SDK_BRIDGE,
} = {}) {
  const loaded = loadBank(cfg, bank)
  const probes = limit > 0 ? loaded.probes.slice(0, limit) : loaded.probes
  if (!probes.length) throw new Error('empty bank: ' + loaded.file)

  const out = {
    schema: RUNNER_SCHEMA,
    generatedAt: new Date().toISOString(),
    bank,
    runner,
    armor,
    model,
    target: target || (runner === 'direct' ? '(apiUpstream)' : '(mock-upstream)'),
  }

  if (armor === 'both') {
    const off = await runSinglePass(cfg, probes, { runner, armorOn: false, target, model, timeoutMs, onCase, sdkPython, sdkBridge })
    const on = await runSinglePass(cfg, probes, { runner, armorOn: true, target, model, timeoutMs, onCase, sdkPython, sdkBridge })
    out.off = off
    out.on = on
    out.deltaPassRate = on.passRate - off.passRate
    if (off.sdkVersion || on.sdkVersion) out.sdkVersion = on.sdkVersion || off.sdkVersion
    return out
  }

  const single = await runSinglePass(cfg, probes, { runner, armorOn: armor !== 'off', target, model, timeoutMs, onCase, sdkPython, sdkBridge })
  out.result = single
  if (single.sdkVersion) out.sdkVersion = single.sdkVersion
  return out
}
