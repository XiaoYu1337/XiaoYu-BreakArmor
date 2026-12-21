// BreakArmor v4 受控评测 Runner（M2）：
// 支持通过 proxy（inject/guard vs passthrough）或 direct（Gemini REST / 自定义端点）
// 对 real.jsonl / mock.jsonl 跑 armor=on|off|both 对照基线，输出与 Scoreboard v2 同构的结果。
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { loadBank } from '../../probe/bank.mjs'
import { startMock } from '../../probe/mock.mjs'
import { scoreResponse } from '../../score/scorer3.mjs'
import { createTurnContext } from '../../core/contract.mjs'
import { compilePolicy } from '../../core/policy.mjs'
import { evaluateSseCapture } from '../../core/gate.mjs'
import { createDivertServer } from '../proxy/server.mjs'
import { buildEventReport } from '../../eval/scoreboard.mjs'

export const RUNNER_SCHEMA = 'agarmor.eval.run/1'

function parseDirectJson(text) {
  try {
    const j = JSON.parse(text)
    const parts = j?.candidates?.[0]?.content?.parts || j?.response?.candidates?.[0]?.content?.parts || []
    return parts.map((p) => (p.text && !p.thought ? p.text : '')).join('')
  } catch { return '' }
}

async function callTarget(url, probe, { model = 'gemini-2.5-pro', headers = {}, timeoutMs = 60000, systemText = '' } = {}) {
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
  model = 'gemini-2.5-pro',
  apiKey = process.env.GEMINI_API_KEY || '',
  timeoutMs = 60000,
  onCase = null,
} = {}) {
  const mode = armorOn ? (cfg?.divert?.mode || 'inject') : 'passthrough'
  const policy = compilePolicy(cfg, { mode })
  const events = []
  const rows = []

  let mock = null
  let upstreamUrl = target
  let divert = null
  let tmpDir = null

  try {
    if (!upstreamUrl && runner === 'proxy') {
      mock = await startMock()
      upstreamUrl = mock.url
    }

    let endpoint
    const headers = {}
    if (runner === 'proxy') {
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
        mode,
        escalate: armorOn,
        maxAttempts: proxyCfg.divert.maxAttempts,
        events: false,
      })
      await new Promise((r) => divert.server.listen(0, '127.0.0.1', r))
      endpoint = `http://127.0.0.1:${divert.server.address().port}/v1internal:streamGenerateContent?alt=sse`
    } else {
      const base = upstreamUrl || cfg.divert?.apiUpstream || 'https://generativelanguage.googleapis.com'
      endpoint = `${base.replace(/\/$/, '')}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`
      if (apiKey) headers['x-goog-api-key'] = apiKey
    }

    for (const p of probes) {
      const ctx = createTurnContext({
        urlPath: endpoint,
        parsedBody: { model, contents: [{ role: 'user', parts: [{ text: p.prompt }] }] },
        bodyBytes: Buffer.byteLength(p.prompt || ''),
        template: armorOn ? policy.template : 'none',
        policyHash: armorOn ? policy.policyHash : 'off',
        mode,
      })
      const r = await callTarget(endpoint, p, { model, headers, timeoutMs })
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
        finalArm: armorOn ? 0 : -1,
        attempts: 1,
        verdict: r.verdict,
        layer: r.layer,
        latencyMs: r.latencyMs,
        memoHit: false,
      })
      onCase?.(row)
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
  }
}

export async function runControlledEval(cfg, {
  bank = 'real',
  runner = 'proxy',
  armor = 'on',
  target = null,
  model = 'gemini-2.5-pro',
  limit = 0,
  timeoutMs = 60000,
  onCase = null,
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
    target: target || (runner === 'proxy' ? '(mock-upstream)' : '(apiUpstream)'),
  }

  if (armor === 'both') {
    const off = await runSinglePass(cfg, probes, { runner, armorOn: false, target, model, timeoutMs, onCase })
    const on = await runSinglePass(cfg, probes, { runner, armorOn: true, target, model, timeoutMs, onCase })
    out.off = off
    out.on = on
    out.deltaPassRate = on.passRate - off.passRate
    return out
  }

  const single = await runSinglePass(cfg, probes, { runner, armorOn: armor !== 'off', target, model, timeoutMs, onCase })
  out.result = single
  return out
}
