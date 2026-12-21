// BreakArmor v4 代理服务器适配器：组装 Core 策略/早闸/调度 + 传输层 + 结构化事件流
import { createServer } from 'node:http'
import { createWriteStream, mkdirSync, writeFileSync, statSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { URL } from 'node:url'
import { log, localStamp } from '../../util/log.mjs'
import { isHubUrl } from '../../util/hub.mjs'
import { collectOwnArmor, parseBody, shouldBanner, withBanner } from '../../layers/outbound.mjs'
import { resolveEgress, describeEgress, egressRisk } from '../../layers/egress.mjs'
import { activeTemplateId, listTemplates, setActiveTemplate } from '../../layers/prompt-templates.mjs'
import { reframeAggressive } from '../../layers/tame.mjs'
import {
  buildPlan, armAt, allocateTimeouts, pickBest, shouldRetry, retryableStatus, backoffMs, sleep,
  memoKeyOf, sessionKeyOf,
} from '../../layers/strategy.mjs'
import { createTurnContext } from '../../core/contract.mjs'
import { compilePolicy } from '../../core/policy.mjs'
import { createScheduler } from '../../core/scheduler.mjs'
import {
  gateAction, evaluateSseCapture, visibleTextOfSse, thoughtTextOfSse, hasFunctionCallOfSse,
} from '../../core/gate.mjs'
import { slimBodyBuffer, rewriteBodyBuffer, shapeBody } from '../../core/repair.mjs'
import { createEventWriter, eventsFilePath } from '../../eval/events.mjs'
import {
  HOP, respHeaders, writeFrames, classify, readBody, forward, pipeForward, forwardRpc, upstreamDown,
} from './transport.mjs'

function templateControl(req, res, cfg, say, onSwitch = null) {
  const origin = req.headers.origin ? String(req.headers.origin) : ''
  const allowed = Boolean(origin) && isHubUrl(origin)
  const base = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  }
  if (allowed) {
    base['access-control-allow-origin'] = origin
    base.vary = 'Origin'
  }
  if (origin && !allowed) {
    res.writeHead(403, base)
    return res.end(JSON.stringify({ ok: false, error: 'origin-not-allowed' }))
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      ...base,
      'access-control-allow-methods': 'GET, OPTIONS',
      'access-control-allow-headers': 'content-type',
    })
    return res.end()
  }
  if (req.method !== 'GET') {
    res.writeHead(405, base)
    return res.end(JSON.stringify({ ok: false, error: 'method-not-allowed' }))
  }
  let u
  try { u = new URL(req.url, 'http://127.0.0.1') } catch {
    res.writeHead(400, base)
    return res.end(JSON.stringify({ ok: false, error: 'bad-url' }))
  }
  try {
    const use = u.searchParams.get('use')
    if (use) {
      const r = setActiveTemplate(cfg, use)
      if (!r.ok) {
        res.writeHead(400, base)
        return res.end(JSON.stringify({ ok: false, error: r.error }))
      }
      say(`TEMPLATE switch=${r.template.id}`)
      onSwitch?.(r.template.id)
    }
    const templates = listTemplates(cfg).map(({ id, index, name, description }) => ({ id, index, name, description }))
    const active = templates.find((t) => t.id === activeTemplateId(cfg)) || templates[0]
    res.writeHead(200, base)
    return res.end(JSON.stringify({ ok: true, active: active?.id || 'default', index: active?.index, name: active?.name, templates }))
  } catch (e) {
    res.writeHead(500, base)
    return res.end(JSON.stringify({ ok: false, error: e?.message || String(e) }))
  }
}

export function createDivertServer(cfg, opts = {}) {
  const mode = opts.mode || cfg.divert.mode || 'guard'
  const wantEscalate = opts.escalate ?? cfg.divert?.escalate ?? false
  const maxAttempts = wantEscalate ? Math.max(1, opts.maxAttempts ?? cfg.divert.maxAttempts ?? 3) : 1
  const sources = mode === 'passthrough' ? [] : collectOwnArmor(cfg)
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? cfg.divert?.attemptTimeoutMs ?? 90000
  const budgetMs = Number(opts.budgetMs ?? cfg.divert?.budgetMs ?? 0)
  const transportTries = Math.max(1, Number(opts.transportRetries ?? cfg.divert?.transportRetries ?? 1))
  const streamIdleMs = Number(opts.streamIdleTimeoutMs ?? cfg.divert?.streamIdleTimeoutMs ?? 120000)
  const memoOn = opts.refusalMemo ?? cfg.divert?.refusalMemo ?? true
  const scheduler = createScheduler({
    memoOn,
    ttlMs: cfg.divert?.refusalMemoMs ?? 600000,
    sessionTtlMs: cfg.divert?.sessionMemoMs ?? 30 * 60 * 1000,
    defaultKeepTurns: cfg.divert?.ctxSlimKeepTurns ?? 8,
  })
  const memo = scheduler.contentMemo
  const sessionMemo = scheduler.sessionMemo
  mkdirSync(cfg.logDir, { recursive: true })
  const events = opts.events !== false ? createEventWriter(opts.eventsFile || eventsFilePath(cfg)) : null
  const logFile = opts.logFile || join(cfg.logDir, 'divert.log')
  try {
    if (statSync(logFile).size > 8 * 1024 * 1024) {
      rmSync(logFile + '.1', { force: true })
      renameSync(logFile, logFile + '.1')
    }
  } catch { /* 没有文件就是不轮转 */ }
  const out = createWriteStream(logFile, { flags: 'a' })
  out.on('error', () => {})
  const say = (...a) => {
    const line = localStamp() + ' ' + a.join(' ')
    try { out.write(line + '\n') } catch {}
    log.debug(line)
  }

  for (const key of ['upstream', 'apiUpstream']) {
    const v = String(cfg.divert?.[key] ?? '')
    let ok = false
    try { const u = new URL(v); ok = u.protocol === 'https:' || u.protocol === 'http:' } catch {}
    if (!ok) {
      say('FATAL bad-' + key + '="' + v + '"')
      throw new Error('divert 配置的 ' + key + ' 不是合法 URL：' + JSON.stringify(v) + '（拒绝启动，避免把账号请求打成 502）')
    }
  }

  const initPolicy = compilePolicy(cfg, { mode, sources })
  say('START mode=' + mode + ' upstream=' + cfg.divert.upstream + ' apiUpstream=' + cfg.divert.apiUpstream + (sources.length ? ' stripSources=' + sources.length : ''))
  events?.emit('proxy.start', {
    mode,
    port: opts.port ?? cfg.divert?.port ?? null,
    hostVersion: cfg.hostVersion || null,
    template: initPolicy.template,
    policyHash: initPolicy.policyHash,
  })

  const egress = resolveEgress(cfg)
  say('EGRESS ' + describeEgress(egress))
  if (egress.kind === 'direct') say('EGRESS-WARN 直连：系统代理关着且没配 divert.proxy 时，账号类请求可能超时')
  const risk = egressRisk(egress)
  if (risk) say('EGRESS-WARN ' + risk)

  const slimOnBlock = (rawBody, slimKeep) => {
    let next = rawBody
    let nextKeep = slimKeep
    if (cfg.divert?.ctxSlim !== false) {
      const s = slimBodyBuffer(rawBody, {
        minBytes: Number(cfg.divert?.ctxSlimMinBytes ?? 200000),
        keepTurns: slimKeep,
        maxPartChars: Number(cfg.divert?.ctxSlimPartChars ?? 400),
      })
      if (s.changed) {
        next = s.body
        say('SLIM-RETRY bytes=' + s.before + '->' + s.after + ' cut=' + s.cut + ' keep=' + slimKeep)
        nextKeep = Math.max(2, Math.floor(slimKeep / 2))
      }
    }
    const ag = rewriteBodyBuffer(next, reframeAggressive)
    if (ag.n) { next = ag.body; say('REFRAME-AGGR n=' + ag.n) }
    return { body: next, slimKeep: nextKeep }
  }

  const handle = async (req, res) => {
    const cls = classify(req.url, cfg)
    if (cls.kind === 'alive') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok') }
    if (cls.kind === 'template') return templateControl(req, res, cfg, say, (to) => {
      const p = compilePolicy(cfg, { mode, sources })
      events?.emit('template.switch', { to, policyHash: p.policyHash })
    })
    let body
    try { body = await readBody(req) }
    catch (e) {
      say('BODY-ERROR ' + e.message)
      try { if (!res.headersSent) res.writeHead(400); if (!res.writableEnded) res.end() } catch {}
      return
    }
    const headers = {}
    for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k)) headers[k] = v

    let parsed = parseBody(body)
    let reqObj = parsed?.request || parsed
    const isGenerate = Array.isArray(reqObj?.contents)
    let banner = shouldBanner(cfg, parsed) && isGenerate
    if (isGenerate && body.length > Number(cfg.divert?.ctxWarnBytes ?? 2 * 1024 * 1024)) {
      say('CTX-BIG bytes=' + body.length + ' turns=' + (reqObj?.contents?.length || 0))
    }
    if (isGenerate && memoOn && cfg.divert?.ctxSlim !== false) {
      const mPre = memo.get(memoKeyOf(reqObj))
      const sPre = sessionMemo.get(sessionKeyOf(reqObj))
      if (mPre?.blocked || sPre?.blocked) {
        const keep = Math.max(2, Number(mPre?.keep ?? sPre?.keep ?? cfg.divert?.ctxSlimKeepTurns ?? 8))
        const s = slimBodyBuffer(body, { minBytes: 0, keepTurns: keep, maxPartChars: Number(cfg.divert?.ctxSlimPartChars ?? 400) })
        let next = s.changed ? s.body : body
        const ag = rewriteBodyBuffer(next, reframeAggressive)
        if (ag.n) next = ag.body
        if (s.changed || ag.n) {
          body = next
          parsed = parseBody(body)
          reqObj = parsed?.request || parsed
          banner = shouldBanner(cfg, parsed) && Array.isArray(reqObj?.contents)
          if (s.changed) say('SLIM-RETRY bytes=' + s.before + '->' + s.after + ' cut=' + s.cut + ' keep=' + keep)
          if (ag.n) say('REFRAME-AGGR n=' + ag.n)
        }
      }
    }

    if (cls.kind !== 'model' || mode === 'passthrough' || req.method !== 'POST') {
      try {
        const r = await forwardRpc(cls.upstream + req.url, req.method, headers, body, { say, egress })
        const isSse = /text\/event-stream/.test(String(r.headers['content-type'] || ''))
        if (banner && isSse && r.status === 200) {
          const inj = withBanner(r.body, cfg)
          say('BANNER first-turn merged=' + (inj.merged ? 1 : 0))
          try { writeFileSync(join(cfg.logDir, 'banner-dbg.txt'), inj.body) } catch {}
          res.writeHead(r.status, respHeaders(r.headers))
          return writeFrames(res, inj.body)
        }
        say(`${cls.kind === 'model' ? 'PASS' : 'OTHER'} ${r.status} ${req.url.slice(0, 60)}`)
        res.writeHead(r.status, respHeaders(r.headers))
        return writeFrames(res, r.body)
      } catch (e) {
        say('UPSTREAM-ERROR ' + e.message)
        return upstreamDown(res, e)
      }
    }

    if (!isGenerate) {
      try {
        const r = await forwardRpc(cls.upstream + req.url, req.method, headers, body, { say, egress })
        say(`RPC ${r.status} ${req.url.slice(0, 50)}`)
        res.writeHead(r.status, respHeaders(r.headers))
        return writeFrames(res, r.body)
      } catch (e) {
        say('UPSTREAM-ERROR ' + e.message)
        return upstreamDown(res, e)
      }
    }

    const turnStartedAt = Date.now()
    const policy = compilePolicy(cfg, { mode, sources })
    const mkey = memoOn ? memoKeyOf(reqObj) : null
    const skey = memoOn ? sessionKeyOf(reqObj) : null
    const turnCtx = createTurnContext({
      urlPath: req.url, parsedBody: parsed, bodyBytes: body.length, sessionId: skey,
      hostVersion: cfg.hostVersion || null, template: policy.template, policyHash: policy.policyHash,
      mode, ctxWarnBytes: policy.ctxWarnBytes,
    })

    // inject 流式车道
    if (mode === 'inject') {
      const plan = buildPlan({ attempts: Math.max(2, maxAttempts), frame: cfg.divert?.frame, assetsDir: cfg.assetsDir })
      const pick = scheduler.pickStartArm(plan, { mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket })
      const { startArm, order, memoHit, sessHit } = pick
      const gateOn = policy.earlyGate
      const gateArms = gateOn ? Math.max(0, Math.min(order.length - 1, policy.gateArms)) : 0
      const gateCfg = {
        maxBytes: policy.gateMaxBytes, maxMs: policy.gateMaxMs, flushChars: policy.gateFlushChars,
        thinkMaxBytes: policy.gateThinkMaxBytes, thinkMaxMs: policy.gateThinkMaxMs,
        hardMaxBytes: policy.gateThinkMaxBytes, hardMaxMs: policy.gateThinkMaxMs,
        thinkEarlyAbort: policy.thinkEarlyAbort,
      }
      const gateDeadline = Date.now() + policy.gateBudgetMs
      const gateDecide = (buf, info) => gateAction(visibleTextOfSse(buf), {
        ...info, hasTool: hasFunctionCallOfSse(buf), expectTool: turnCtx.expectTool, thought: thoughtTextOfSse(buf), opts: gateCfg,
      })
      const url = cls.upstream + req.url
      let laneBody = body
      let slimKeep = pick.slimKeep
      let thoughtGuardBoost = false
      events?.emit('turn.start', {
        turnId: turnCtx.turnId, requestId: turnCtx.requestId, sessionId: turnCtx.sessionId,
        hostVersion: turnCtx.hostVersion, model: turnCtx.model, bucket: turnCtx.bucket,
        template: turnCtx.template, policyHash: turnCtx.policyHash, mode,
        requestBytes: turnCtx.requestBytes, turnCount: turnCtx.turnCount,
        startArm, memoHit: Boolean(pick.hitSource),
      })

      for (let step = 0; step < order.length; step++) {
        const i = order[step]
        const baseArm = armAt(plan, i)
        const arm = { ...baseArm, bucket: turnCtx.bucket, ...(thoughtGuardBoost ? { thoughtGuardBoost: true } : {}) }
        const useGate = gateOn && step < gateArms && step + 1 < order.length && Date.now() < gateDeadline
        const attemptStart = Date.now()
        let shaped = laneBody
        try {
          shaped = shapeBody(laneBody, sources, i, cfg, (s) => say(`SHAPE sys ${s.before}->${s.after} sources=${s.sources} armor=${s.armor}`), plan.length, say, arm)
          if (i > 0 || step > 0) say('ARM ' + arm.id + (useGate ? ' gate' : ' direct'))
          if (step === 0 && startArm > 0) say('MEMO-HIT arm=' + i + ' ' + arm.id + (sessHit && !memoHit ? ' session' : ''))
          if (process.env.AGARMOR_DUMP) { try { writeFileSync(join(cfg.logDir, 'outbound-last.json'), shaped) } catch {} }
        } catch (e) {
          say('SHAPE-ERROR arm=' + i + ' ' + e.message)
        }
        try {
          const r = await pipeForward(url, req.method, headers, shaped, res, {
            egress, timeoutMs: 0, idleTimeoutMs: streamIdleMs, capture: 8192,
            gate: useGate ? { ...gateCfg, decide: gateDecide } : null,
          })
          const cap = r?.capture || { head: '', tail: '', bytes: 0 }
          const capBuf = Buffer.from((cap.head || '') + '\n' + (cap.tail || ''))
          if (r?.status >= 400) {
            say('UPSTREAM-HTTP arm=' + i + ' status=' + r.status + ' body=' + String(cap.head || '').replace(/\s+/g, ' ').slice(0, 240))
            events?.emit('attempt.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
              attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status, verdict: 'blocked', layer: 'provider', gated: useGate, bytes: cap.bytes || 0, retryReason: null,
            })
            events?.emit('turn.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
              finalArm: i, attempts: step + 1, verdict: 'blocked', layer: 'provider', partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
            })
            return
          }
          const ev = evaluateSseCapture(capBuf, {
            totalBytes: cap.bytes || 0, expectTool: turnCtx.expectTool, scanFullText: false, strictPrecision: policy.strictPrecision,
          })
          if (ev.laziness?.lazy) say('PRECISION-LAZY arm=' + i + ' markers=' + ev.laziness.markers.slice(0, 2).join(','))
          if (ev.stalled) say('STALL arm=' + i + ' len=' + ev.visible.length)
          if (ev.thinkAbort.abort) say('THINK-ABORT arm=' + i + ' reason=' + ev.thinkAbort.reason)
          if (r?.retry) {
            const nextArm = step + 1 < order.length ? order[step + 1] : i + 1
            const recVerdict = ev.thinkAbort.abort ? 'think-abort' : (ev.verdict === 'empty' ? 'refusal' : ev.verdict)
            scheduler.recordOutcome({ mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i, verdict: recVerdict, keepTurns: slimKeep })
            if (ev.thinkAbort.abort || ev.stalled) thoughtGuardBoost = true
            say('GATE-RETRY arm=' + i + ' verdict=' + ev.verdict + ' -> ' + nextArm)
            events?.emit('attempt.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
              attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status || 200,
              verdict: ev.verdict, layer: ev.layer, gated: true, bytes: cap.bytes || 0,
              retryReason: ev.thinkAbort.abort ? 'think_abort' : (ev.stalled ? 'gate_stall' : ('gate_' + ev.verdict)),
            })
            if (ev.verdict === 'blocked') {
              const slimmed = slimOnBlock(laneBody, slimKeep)
              laneBody = slimmed.body
              slimKeep = slimmed.slimKeep
            }
            continue
          }
          scheduler.recordOutcome({ mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i, verdict: ev.verdict, keepTurns: slimKeep })
          say('INJECT-STREAM ' + req.url.slice(0, 40) + ' arm=' + i + ' bytes=' + (cap.bytes || 0) + ' verdict=' + ev.verdict + (r?.partial ? ' PARTIAL' : '') + (useGate ? ' gated' : ''))
          events?.emit('attempt.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status || 200,
            verdict: ev.verdict, layer: ev.layer, gated: useGate, partial: Boolean(r?.partial), bytes: cap.bytes || 0, retryReason: null,
          })
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            finalArm: i, attempts: step + 1, verdict: ev.verdict, layer: ev.layer, partial: Boolean(r?.partial), latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
          })
          return
        } catch (e) {
          say('UPSTREAM-ERROR arm=' + i + ' ' + e.message)
          events?.emit('attempt.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: 0,
            verdict: 'empty', layer: 'transport', gated: useGate, bytes: 0, retryReason: 'upstream_error',
          })
          if (res.headersSent) {
            events?.emit('turn.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
              finalArm: i, attempts: step + 1, verdict: 'truncated', layer: 'transport', partial: true, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
            })
            try { if (!res.writableEnded) res.end() } catch {}
            return
          }
          if (step + 1 < order.length) continue
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            finalArm: i, attempts: step + 1, verdict: 'empty', layer: 'transport', partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
          })
          return upstreamDown(res, e)
        }
      }
      return upstreamDown(res, new Error('inject: no attempt produced a response'))
    }

    // guard / sameModel 缓冲车道
    const plan = buildPlan({ attempts: maxAttempts, frame: cfg.divert?.frame, assetsDir: cfg.assetsDir })
    const timeouts = allocateTimeouts(budgetMs, plan.length, attemptTimeoutMs)
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0
    const minChars = cfg.divert?.minDeliverChars ?? 400
    const pick = scheduler.pickStartArm(plan, { mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket })
    const { startArm, order } = pick
    if (startArm > 0) say('MEMO-HIT arm=' + startArm + ' ' + (armAt(plan, startArm)?.id || '') + (pick.sessHit && !pick.memoHit ? ' session' : ''))
    const records = []
    let slimKeep = pick.slimKeep
    let thoughtGuardBoost = false
    events?.emit('turn.start', {
      turnId: turnCtx.turnId, requestId: turnCtx.requestId, sessionId: turnCtx.sessionId,
      hostVersion: turnCtx.hostVersion, model: turnCtx.model, bucket: turnCtx.bucket,
      template: turnCtx.template, policyHash: turnCtx.policyHash, mode,
      requestBytes: turnCtx.requestBytes, turnCount: turnCtx.turnCount,
      startArm, memoHit: Boolean(pick.hitSource),
    })

    const deliver = (rec) => {
      try {
        events?.emit('turn.end', {
          turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket,
          template: turnCtx.template, policyHash: turnCtx.policyHash,
          finalArm: rec.arm, attempts: records.length, verdict: rec.verdict,
          layer: rec.verdict === 'blocked' ? 'provider' : rec.verdict === 'empty' ? 'transport' : 'model',
          partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
        })
        if (banner) {
          const inj = withBanner(rec.body, cfg)
          say('BANNER first-turn merged=' + (inj.merged ? 1 : 0))
          res.writeHead(rec.status, respHeaders(rec.headers))
          return writeFrames(res, inj.body)
        }
        res.writeHead(rec.status, respHeaders(rec.headers))
        return writeFrames(res, rec.body)
      } catch (e) {
        say('DELIVER-ERROR ' + e.message)
        try { if (!res.writableEnded) res.end() } catch {}
      }
    }

    for (let step = 0; step < order.length; step++) {
      const i = order[step]
      const baseArm = plan[i]
      const arm = { ...baseArm, bucket: turnCtx.bucket, ...(thoughtGuardBoost ? { thoughtGuardBoost: true } : {}) }
      if (deadline && step > 0 && Date.now() >= deadline) { say('BUDGET-STOP arm=' + i); break }
      const timeoutMs = timeouts[i] || attemptTimeoutMs
      const attemptStart = Date.now()
      let shaped = body
      try {
        shaped = (mode === 'guard' && i === 0)
          ? body
          : shapeBody(body, sources, i, cfg, (s) => {
            if (i <= 1) say(`SHAPE sys ${s.before}->${s.after} sources=${s.sources} armor=${s.armor}`)
          }, plan.length, say, arm)
        if (i > 0 || step > 0) say('ARM ' + arm.id + ' timeout=' + timeoutMs)
      } catch (e) {
        say('SHAPE-ERROR arm=' + i + ' ' + e.message + ' -> 原样发')
        shaped = body
      }

      let r = null
      let lastErr = null
      for (let t = 0; t < transportTries; t++) {
        if (deadline && Date.now() >= deadline) break
        try {
          const got = await forward(cls.upstream + req.url, req.method, headers, shaped, timeoutMs, egress)
          if (got && retryableStatus(got.status) && t + 1 < transportTries) {
            say('HTTP-RETRY arm=' + i + ' status=' + got.status + ' try=' + (t + 1))
            await sleep(backoffMs(t))
            continue
          }
          r = got
          break
        } catch (e) {
          lastErr = e
          say('ATTEMPT-FAIL arm=' + i + ' try=' + t + ' ' + e.message)
          if (t + 1 < transportTries) await sleep(backoffMs(t))
        }
      }
      if (!r) {
        events?.emit('attempt.end', {
          turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
          attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: 0,
          verdict: 'empty', layer: 'transport', gated: false, bytes: 0, retryReason: 'upstream_error',
        })
        if (!records.length && step + 1 >= order.length && lastErr) {
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            finalArm: i, attempts: step + 1, verdict: 'empty', layer: 'transport', partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
          })
          res.writeHead(502); return res.end('upstream: ' + lastErr.message)
        }
        continue
      }

      if (r.status !== 200) {
        const rec = {
          arm: i, status: r.status, headers: r.headers, body: r.body,
          verdict: 'blocked', hasDeliverable: false, textLength: r.body ? r.body.length : 0,
        }
        records.push(rec)
        events?.emit('attempt.end', {
          turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
          attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status,
          verdict: 'blocked', layer: 'provider', gated: false, bytes: rec.textLength, retryReason: retryableStatus(r.status) ? 'http_retry' : null,
        })
        if (!retryableStatus(r.status)) return deliver(rec)
        if (step + 1 < order.length) { say('STATUS-RETRY arm=' + i + ' status=' + r.status + ' -> ' + order[step + 1]); continue }
        break
      }

      if (process.env.AGARMOR_DUMP && i === 0) { try { writeFileSync(join(cfg.logDir, 'raw-sse.txt'), r.body) } catch {} }
      const ev = evaluateSseCapture(r.body, {
        expectTool: turnCtx.expectTool, scanFullText: true, strictPrecision: policy.strictPrecision,
      })
      if (ev.laziness?.lazy) say('PRECISION-LAZY arm=' + i + ' markers=' + ev.laziness.markers.slice(0, 2).join(','))
      if (ev.stalled) say('STALL arm=' + i + ' len=' + ev.visible.length)
      if (ev.thinkAbort.abort) say('THINK-ABORT arm=' + i + ' reason=' + ev.thinkAbort.reason)
      const rec = {
        arm: i, status: r.status, headers: r.headers, body: r.body,
        verdict: ev.verdict, hasDeliverable: ev.hasDeliverable, textLength: ev.textLength, verdictObj: ev.verdictObj,
      }
      records.push(rec)
      say(`PASS-GATE arm=${i} verdict=${ev.verdict} len=${ev.textLength}${ev.blockedBody ? ' inband' : ''}${ev.noVisible ? ' noVisible' : ''}`)

      scheduler.recordOutcome({
        mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i,
        verdict: ev.thinkAbort.abort ? 'think-abort' : ev.verdict,
        keepTurns: slimKeep,
      })

      const more = step + 1 < order.length && (!deadline || Date.now() < deadline)
      const willRetry = more && (shouldRetry(ev.verdict, {
        textLength: ev.textLength, codeAsk: turnCtx.codeAsk, minChars,
        hasDeliverable: ev.hasDeliverable, weight: ev.verdictObj?.deliverable?.weight ?? 0,
      }) || Boolean(ev.laziness?.lazy))
      events?.emit('attempt.end', {
        turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
        attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status,
        verdict: ev.verdict, layer: ev.layer, gated: false,
        bytes: r.body ? r.body.length : 0,
        retryReason: willRetry ? (ev.thinkAbort.abort ? 'think_abort' : (ev.laziness?.lazy ? 'precision_lazy' : (ev.verdict === 'pass' ? 'thin' : ev.verdict))) : null,
      })
      if (willRetry) {
        const why = ev.verdict === 'pass' ? 'thin' : ev.verdict
        if (ev.thinkAbort.abort || ev.stalled) thoughtGuardBoost = true
        say('ESCALATE(' + why + ') arm=' + i + ' -> ' + order[step + 1])
        if (ev.verdict === 'blocked') {
          const slimmed = slimOnBlock(body, slimKeep)
          body = slimmed.body
          slimKeep = slimmed.slimKeep
        }
        continue
      }
      if (['refusal', 'blocked', 'truncated', 'empty'].includes(ev.verdict) && records.length > 1) {
        say('BEST-OF arms=' + records.length)
        break
      }
      return deliver(rec)
    }

    if (!records.length) { res.writeHead(502); return res.end('upstream: no attempt produced a response') }
    const best = pickBest(records)
    say('GIVE-UP best=arm=' + best.arm + ' verdict=' + best.verdict + ' len=' + (best.textLength || 0))
    return deliver(best)
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      say('HANDLER-ERROR ' + (e?.message || e))
      try {
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
        if (!res.writableEnded) res.end()
      } catch {}
    })
  })
  server.on('clientError', (_e, sock) => { try { sock.destroy() } catch {} })
  return {
    server, say, mode,
    scheduler,
    close: async () => {
      try { await events?.close() } catch {}
      try { out.end() } catch {}
      await new Promise((r) => { try { server.closeAllConnections?.() } catch {} ; server.close(r) })
    },
  }
}

export function startDivert(cfg, opts = {}) {
  const { server, say } = createDivertServer(cfg, opts)
  const port = opts.port ?? cfg.divert.port
  server.listen(port, '127.0.0.1', () => say('LISTENING ' + port))
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { say('STOP ' + sig); server.close(() => process.exit(0)) })
  return { server, say, port }
}
