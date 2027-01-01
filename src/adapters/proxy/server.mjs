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
import { createTurnContext, extractModel } from '../../core/contract.mjs'
import { compilePolicy } from '../../core/policy.mjs'
import { BUILTIN_MODEL_PROFILES, resolveModelProfile } from '../../core/model-profiles.mjs'
import { createScheduler } from '../../core/scheduler.mjs'
import {
  gateAction, evaluateSseCapture, visibleTextOfSse, thoughtTextOfSse, hasFunctionCallOfSse, hasSubstantiveFunctionCallOfSse, sseSafetyMetaOfSse,
  isSalvageablePartial, sanitizePartialSseFrames,
} from '../../core/gate.mjs'
import { slimBodyBuffer, rewriteBodyBuffer, shapeBody } from '../../core/repair.mjs'
import { createEventWriter, eventsFilePath } from '../../eval/events.mjs'
import {
  HOP, respHeaders, writeFrames, classify, readBody, forward, pipeForward, forwardRpc, upstreamDown,
} from './transport.mjs'

function thinkAbortDetail(ev) {
  const hit = String(ev?.thinkAbort?.hit || '').replace(/\s+/g, ' ').trim().slice(0, 80)
  const rawThought = String(ev?.thought || '').replace(/\s+/g, ' ').trim()
  let excerpt = ''
  if (rawThought) {
    if (hit) {
      const idx = rawThought.toLowerCase().indexOf(hit.toLowerCase())
      if (idx >= 0) {
        const start = Math.max(0, idx - 80)
        const end = Math.min(rawThought.length, idx + hit.length + 160)
        excerpt = (start > 0 ? '...' : '') + rawThought.slice(start, end) + (end < rawThought.length ? '...' : '')
      }
    }
    if (!excerpt) excerpt = rawThought.slice(-240)
  }
  return { hit, excerpt }
}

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

function widgetControl(req, res, cfg, state, say) {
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
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'content-type',
    })
    return res.end()
  }
  if (req.method !== 'GET' && req.method !== 'POST') {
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
    const action = u.searchParams.get('action') || (use ? 'template' : '')
    let actionNote = null
    if (action === 'template') {
      if (!use) {
        res.writeHead(400, base)
        return res.end(JSON.stringify({ ok: false, error: 'missing-template-id' }))
      }
      const r = setActiveTemplate(cfg, use)
      if (!r.ok) {
        res.writeHead(400, base)
        return res.end(JSON.stringify({ ok: false, error: r.error }))
      }
      say(`TEMPLATE switch=${r.template.id}`)
      state.onTemplateSwitch?.(r.template.id)
      actionNote = `已切换至${r.template.name}`
    } else if (action === 'bypass') {
      if (state.forcedMode === 'passthrough') {
        res.writeHead(400, base)
        return res.end(JSON.stringify({ ok: false, error: 'proxy-locked-passthrough' }))
      }
      const val = u.searchParams.get('value')
      const next = (val === null || val === '' || val === 'toggle')
        ? !state.getBypass()
        : (val === '1' || val === 'true' || val === 'on')
      state.setBypass(next)
      say(`BYPASS ${next ? 'on' : 'off'}`)
      state.onBypassSwitch?.(next)
      actionNote = next ? '已切为临时直连（跳过破甲注入）' : '已恢复破甲注入'
    } else if (action === 'clear_memo') {
      const cleared = state.clearMemo()
      say(`MEMO-CLEAR count=${cleared}`)
      state.onClearMemo?.(cleared)
      actionNote = cleared > 0 ? `已清空 ${cleared} 条拒答记忆` : '当前无拒答缓存'
    } else if (action) {
      res.writeHead(400, base)
      return res.end(JSON.stringify({ ok: false, error: 'unknown-action' }))
    }
    res.writeHead(200, base)
    return res.end(JSON.stringify({ ...state.snapshot(), ...(actionNote ? { actionNote } : {}) }))
  } catch (e) {
    res.writeHead(500, base)
    return res.end(JSON.stringify({ ok: false, error: e?.message || String(e) }))
  }
}

export function createDivertServer(cfg, opts = {}) {
  const forcedMode = opts.mode ?? null
  const mode = forcedMode || cfg.divert.mode || 'guard'
  const wantEscalate = opts.escalate ?? cfg.divert?.escalate ?? false
  const maxAttempts = wantEscalate ? Math.max(1, opts.maxAttempts ?? cfg.divert.maxAttempts ?? 3) : 1
  const sources = mode === 'passthrough' ? [] : collectOwnArmor(cfg)
  const attemptTimeoutMs = opts.attemptTimeoutMs ?? cfg.divert?.attemptTimeoutMs ?? 90000
  const budgetMs = Number(opts.budgetMs ?? cfg.divert?.budgetMs ?? 0)
  const transportTries = Math.max(1, Number(opts.transportRetries ?? cfg.divert?.transportRetries ?? 1))
  const streamIdleMs = Number(opts.streamIdleTimeoutMs ?? cfg.divert?.streamIdleTimeoutMs ?? 120000)
  // 捕获必须覆盖整段流：只留首尾 8KB 时，单个巨大的 thinking SSE 行会把两段都截成坏 JSON，
  // evaluateSseCapture() 会误把"有完整交付但无可见文本"判成 provider blocked。
  const captureBytes = Math.max(65536, Number(cfg.divert?.captureBytes ?? 4 * 1024 * 1024))
  const salvageTailMinChars = Math.max(120, Number(cfg.divert?.salvageTailMinChars ?? 260))
  const memoOn = opts.refusalMemo ?? cfg.divert?.refusalMemo ?? true
  const scheduler = createScheduler({
    memoOn,
    ttlMs: cfg.divert?.refusalMemoMs ?? 600000,
    sessionTtlMs: cfg.divert?.sessionMemoMs ?? 30 * 60 * 1000,
    defaultKeepTurns: cfg.divert?.ctxSlimKeepTurns ?? 8,
  })
  const memo = scheduler.contentMemo
  const sessionMemo = scheduler.sessionMemo
  let runtimeBypass = false
  let lastAux = null
  const recentTurns = []
  const MAX_RECENT_TURNS = 8
  const traceTag = (armIndex, verdict, thinkAbort = false, stepModel = '', baseModel = '') => {
    const tag = thinkAbort ? '思' : ({ blocked: '拦', refusal: '拒', empty: '空', truncated: '断', pass: '过', fallback: '软' }[verdict] || verdict)
    let eff = ''
    if (stepModel && baseModel && stepModel !== baseModel) {
      if (/-low$/i.test(stepModel)) eff = '(低)'
      else if (/-medium$/i.test(stepModel)) eff = '(中)'
    }
    return 'A' + armIndex + tag + eff
  }
  const recordWidgetTurn = (entry) => {
    try {
      const item = { ts: Date.now(), ...entry }
      if (item.bucket === 'title_gen' || (item.profileId === 'unknown' && /flash-lite/i.test(String(item.model || '')))) {
        lastAux = item
        return
      }
      recentTurns.unshift(item)
      if (recentTurns.length > MAX_RECENT_TURNS) recentTurns.length = MAX_RECENT_TURNS
    } catch {}
  }
  const PROFILE_SAMPLES = {
    hydrogen: 'gemini-4-hydrogen-xhigh',
    helium: 'gemini-helium-xhigh',
    neon: 'gemini-4-neon-high',
    carbon: 'gemini-4-carbon-high',
    claude: 'claude-opus-5-5-medium',
  }
  const widgetState = {
    forcedMode,
    getBypass: () => runtimeBypass,
    setBypass: (v) => { runtimeBypass = Boolean(v) },
    clearMemo: () => {
      const n = memo.size + sessionMemo.size
      memo.clear()
      sessionMemo.clear()
      return n
    },
    onTemplateSwitch: (to) => {
      const p = compilePolicy(cfg, { mode, sources, maxAttempts })
      events?.emit('template.switch', { to, policyHash: p.policyHash })
    },
    onBypassSwitch: (bypass) => events?.emit('bypass.switch', { bypass }),
    onClearMemo: (cleared) => events?.emit('memo.clear', { cleared }),
    snapshot: () => {
      const templates = listTemplates(cfg).map(({ id, index, name, description }) => ({ id, index, name, description }))
      const active = templates.find((t) => t.id === activeTemplateId(cfg)) || templates[0]
      const profiles = BUILTIN_MODEL_PROFILES.map((b) => {
        const p = resolveModelProfile(PROFILE_SAMPLES[b.id] || b.id, cfg)
        return {
          id: p.id,
          label: p.label,
          family: p.family,
          armorEnabled: Boolean(p.armorEnabled) && !(runtimeBypass && !forcedMode) && mode !== 'passthrough',
          configuredArmor: Boolean(p.armorEnabled),
          candidate: p.candidate || null,
          maxAttempts: p.maxAttempts ?? null,
          legacy: Boolean(p.legacy),
          template: p.legacy ? (active?.id || 'default') : (p.template || 'none'),
        }
      })
      const armStats = scheduler.snapshotStats().filter((s) => s.total > 0).slice(0, 12)
      return {
        ok: true,
        alive: true,
        port: opts.port ?? cfg.divert?.port ?? 50100,
        mode: (runtimeBypass && !forcedMode) ? 'passthrough' : mode,
        configuredMode: mode,
        runtimeBypass: Boolean(runtimeBypass && !forcedMode),
        active: active?.id || 'default',
        index: active?.index || 1,
        name: active?.name || '',
        templates,
        profiles,
        memo: { content: memo.size, session: sessionMemo.size, total: memo.size + sessionMemo.size },
        recentTurns: recentTurns.slice(0, MAX_RECENT_TURNS),
        lastAux,
        armStats,
      }
    },
  }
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

  const initPolicy = compilePolicy(cfg, { mode, sources, maxAttempts })
  say('START mode=' + mode + ' upstream=' + cfg.divert.upstream + ' apiUpstream=' + cfg.divert.apiUpstream + (sources.length ? ' stripSources=' + sources.length : ''))
  say('MODEL-POLICY ' + (forcedMode ? 'forced-legacy' : 'gated') + ' '
    + [['hydrogen', 'gemini-4-hydrogen'], ['helium', 'gemini-helium'], ['neon', 'gemini-4-neon'], ['carbon', 'gemini-4-carbon'], ['claude', 'claude-opus-5-5']]
      .map(([id, example]) => { const p = resolveModelProfile(example, cfg); return `${id}=${p.armorEnabled ? 'on' : 'off'}/${p.maxAttempts ?? 'global'}` }).join(' ')
    + ' unknown=off/1')
  events?.emit('proxy.start', {
    mode,
    modelGated: !forcedMode,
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
      const parsed = parseBody(rawBody)
      const turns = Array.isArray((parsed?.request || parsed)?.contents) ? (parsed.request || parsed).contents.length : 0
      const minBytes = Math.min(Number(cfg.divert?.ctxSlimMinBytes ?? 200000), 32768)
      const maxPartChars = Number(cfg.divert?.ctxSlimPartChars ?? 400)
      let effectiveKeep = turns > 2 ? Math.min(slimKeep, Math.max(2, turns - 2)) : slimKeep
      let s = slimBodyBuffer(rawBody, { minBytes, keepTurns: effectiveKeep, maxPartChars })
      while (!s.changed && rawBody.length >= minBytes && effectiveKeep > 2) {
        effectiveKeep = Math.max(2, effectiveKeep - 1)
        s = slimBodyBuffer(rawBody, { minBytes, keepTurns: effectiveKeep, maxPartChars })
      }
      if (s.changed) {
        next = s.body
        say('SLIM-RETRY bytes=' + s.before + '->' + s.after + ' cut=' + s.cut + ' keep=' + effectiveKeep)
        nextKeep = Math.max(2, Math.floor(effectiveKeep / 2))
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
      const p = compilePolicy(cfg, { mode, sources, maxAttempts })
      events?.emit('template.switch', { to, policyHash: p.policyHash })
    })
    if (cls.kind === 'widget') return widgetControl(req, res, cfg, widgetState, say)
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
    const model = extractModel(req.url, parsed)
    const bypassActive = Boolean(runtimeBypass && !forcedMode)
    const requestedMode = bypassActive ? 'passthrough' : mode
    const policy = compilePolicy(cfg, {
      mode: requestedMode, sources, model, maxAttempts,
      ignoreModelProfile: Boolean(forcedMode),
    })
    const effectiveMode = policy.mode
    const armorActive = policy.armorEnabled
    const bannerAllowed = policy.profileId === 'legacy' || armorActive
    let banner = bannerAllowed && shouldBanner(cfg, parsed) && isGenerate
    if (isGenerate && body.length > Number(cfg.divert?.ctxWarnBytes ?? 2 * 1024 * 1024)) {
      say('CTX-BIG bytes=' + body.length + ' turns=' + (reqObj?.contents?.length || 0))
    }
    const turnStartedAt = Date.now()
    const memoRawKey = memoOn ? memoKeyOf(reqObj) : null
    const sessionRawKey = memoOn ? sessionKeyOf(reqObj) : null
    // 拒答记忆按完整策略命名空间隔离：同一段 contents 切模型/候选时不能继承另一条跑道的臂与 keep。
    const memoScope = `${policy.profileId}:${policy.candidate || 'none'}:${policy.policyHash}`
    const mkey = memoRawKey ? memoScope + '|' + memoRawKey : null
    const skey = sessionRawKey ? memoScope + '|' + sessionRawKey : null

    if (isGenerate && armorActive && memoOn && cfg.divert?.ctxSlim !== false) {
      const mPre = mkey ? memo.get(mkey) : null
      const sPre = skey ? sessionMemo.get(skey) : null
      if (mPre?.blocked || sPre?.blocked) {
        const skipPreSlim = Boolean(mPre?.skipSlim || sPre?.skipSlim)
        const keep = Math.max(2, Number(mPre?.keep ?? sPre?.keep ?? cfg.divert?.ctxSlimKeepTurns ?? 8))
        const maxPartChars = Number(cfg.divert?.ctxSlimPartChars ?? 400)
        let s = { changed: false, cut: 0, before: body.length, after: body.length }
        if (!skipPreSlim) {
          s = slimBodyBuffer(body, { minBytes: 0, keepTurns: keep, maxPartChars })
          if (!s.changed && Array.isArray(reqObj?.contents) && reqObj.contents.length > 2) {
            let tryKeep = Math.min(keep, Math.max(2, reqObj.contents.length - 2))
            while (!s.changed && tryKeep >= 2) {
              s = slimBodyBuffer(body, { minBytes: 0, keepTurns: tryKeep, maxPartChars })
              tryKeep--
            }
          }
        }
        let next = s.changed ? s.body : body
        const ag = rewriteBodyBuffer(next, reframeAggressive)
        if (ag.n) next = ag.body
        if (s.changed || ag.n) {
          body = next
          parsed = parseBody(body)
          reqObj = parsed?.request || parsed
          banner = bannerAllowed && shouldBanner(cfg, parsed) && Array.isArray(reqObj?.contents)
          if (s.changed) say('SLIM-RETRY bytes=' + s.before + '->' + s.after + ' cut=' + s.cut + ' keep=' + keep)
          if (ag.n) say('REFRAME-AGGR n=' + ag.n)
        }
      }
    }

    const turnCtx = createTurnContext({
      urlPath: req.url, parsedBody: parsed, bodyBytes: body.length, sessionId: sessionRawKey,
      hostVersion: cfg.hostVersion || null, template: policy.template, policyHash: policy.policyHash,
      mode: effectiveMode, ctxWarnBytes: policy.ctxWarnBytes,
    })

    if (cls.kind !== 'model' || effectiveMode === 'passthrough' || req.method !== 'POST') {
      const trackBaseline = cls.kind === 'model' && req.method === 'POST' && isGenerate
        && ((!armorActive && policy.profileId !== 'legacy') || bypassActive)
      if (trackBaseline) {
        events?.emit('turn.start', {
          turnId: turnCtx.turnId, requestId: turnCtx.requestId, sessionId: turnCtx.sessionId,
          hostVersion: turnCtx.hostVersion, model: turnCtx.model, bucket: turnCtx.bucket,
          modelProfile: policy.profileId, template: 'none', policyHash: policy.policyHash, mode: 'passthrough',
          requestBytes: turnCtx.requestBytes, turnCount: turnCtx.turnCount,
          startArm: -1, memoHit: false,
        })
      }
      try {
        const r = await forwardRpc(cls.upstream + req.url, req.method, headers, body, { say, egress })
        const isSse = /text\/event-stream/.test(String(r.headers['content-type'] || ''))
        if (trackBaseline) {
          let verdict = 'pass', layer = 'model', textLength = 0
          const rbody = r.body || Buffer.alloc(0)
          if (r.status >= 400) {
            verdict = 'blocked'; layer = 'provider'
          } else if (isSse) {
            const ev = evaluateSseCapture(rbody, { expectTool: turnCtx.expectTool, scanFullText: true, strictPrecision: false })
            verdict = ev.verdict; layer = ev.layer; textLength = ev.textLength
          }
          events?.emit('attempt.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket,
            modelProfile: policy.profileId, template: 'none', policyHash: policy.policyHash, mode: 'passthrough',
            attempt: 0, armIndex: -1, armId: 'PASSTHROUGH', latencyMs: Date.now() - turnStartedAt,
            httpStatus: r.status, verdict, layer, gated: false, bytes: rbody.length, retryReason: null,
          })
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket,
            modelProfile: policy.profileId, template: 'none', policyHash: policy.policyHash, mode: 'passthrough',
            finalArm: -1, attempts: 1, verdict, layer, partial: false,
            latencyMs: Date.now() - turnStartedAt, memoHit: false,
          })
          recordWidgetTurn({
            model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
            template: 'none', mode: 'passthrough', bypass: bypassActive,
            startArm: -1, finalArm: -1, attempts: 1, verdict, layer, latencyMs: Date.now() - turnStartedAt, memoHit: false,
          })
          say(`PASSTHROUGH-MODEL ${turnCtx.model} profile=${policy.profileId} verdict=${verdict}`)
        }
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
        if (trackBaseline) {
          events?.emit('attempt.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket,
            modelProfile: policy.profileId, template: 'none', policyHash: policy.policyHash, mode: 'passthrough',
            attempt: 0, armIndex: -1, armId: 'PASSTHROUGH', latencyMs: Date.now() - turnStartedAt,
            httpStatus: 0, verdict: 'empty', layer: 'transport', gated: false, bytes: 0, retryReason: 'upstream_error',
          })
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket,
            modelProfile: policy.profileId, template: 'none', policyHash: policy.policyHash, mode: 'passthrough',
            finalArm: -1, attempts: 1, verdict: 'empty', layer: 'transport', partial: false,
            latencyMs: Date.now() - turnStartedAt, memoHit: false,
          })
          recordWidgetTurn({
            model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
            template: 'none', mode: 'passthrough', bypass: bypassActive,
            startArm: -1, finalArm: -1, attempts: 1, verdict: 'empty', layer: 'transport', latencyMs: Date.now() - turnStartedAt, memoHit: false,
          })
        }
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

    // inject 流式车道
    if (effectiveMode === 'inject') {
      const planAttempts = policy.legacyProfile ? Math.max(2, policy.maxAttempts) : policy.maxAttempts
      const plan = buildPlan({
        attempts: planAttempts, frame: policy.frame, assetsDir: cfg.assetsDir,
        profileId: policy.profileId, hasModelPrompt: Boolean(policy.modelPromptText),
      })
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
      const gateDecide = (buf, info) => {
        const hasTool = hasFunctionCallOfSse(buf)
        const hasSubstantiveTool = hasSubstantiveFunctionCallOfSse(buf)
        const action = gateAction(visibleTextOfSse(buf), {
          ...info, hasTool, hasSubstantiveTool, expectTool: turnCtx.expectTool, thought: thoughtTextOfSse(buf), opts: gateCfg,
        })
        if (info.ended && !hasSubstantiveTool && sseSafetyMetaOfSse(buf).blocked && policy.retryOnBlocked !== false) {
          return 'retry'
        }
        if (action === 'retry' && policy.retryOnBlocked === false) return 'flush'
        return action
      }
      const url = cls.upstream + req.url
      let laneBody = body
      let slimKeep = pick.slimKeep
      let thoughtGuardBoost = false
      let lastThinkHit = null
      const armTrace = []
      events?.emit('turn.start', {
        turnId: turnCtx.turnId, requestId: turnCtx.requestId, sessionId: turnCtx.sessionId,
        hostVersion: turnCtx.hostVersion, model: turnCtx.model, bucket: turnCtx.bucket,
        modelProfile: policy.profileId, candidate: policy.candidate, template: turnCtx.template,
        policyHash: turnCtx.policyHash, mode: effectiveMode,
        requestBytes: turnCtx.requestBytes, turnCount: turnCtx.turnCount,
        startArm, memoHit: Boolean(pick.hitSource),
      })

      for (let step = 0; step < order.length; step++) {
        const i = order[step]
        const baseArm = armAt(plan, i)
        const arm = { ...baseArm, bucket: turnCtx.bucket, urlPath: req.url, ...(thoughtGuardBoost ? { thoughtGuardBoost: true } : {}) }
        const useGate = gateOn && step < gateArms && step + 1 < order.length && Date.now() < gateDeadline
        const attemptStart = Date.now()
        let shaped = laneBody
        let stepModel = turnCtx.model
        try {
          shaped = shapeBody(laneBody, sources, i, cfg, (s) => say(`SHAPE sys ${s.before}->${s.after} sources=${s.sources} armor=${s.armor}`), plan.length, say, arm, policy)
          stepModel = extractModel(req.url, parseBody(shaped)) || turnCtx.model
          if (i > 0 || step > 0) say('ARM ' + arm.id + (useGate ? ' gate' : ' direct'))
          if (step === 0 && startArm > 0) say('MEMO-HIT arm=' + i + ' ' + arm.id + (sessHit && !memoHit ? ' session' : ''))
          if (process.env.AGARMOR_DUMP) { try { writeFileSync(join(cfg.logDir, 'outbound-last.json'), shaped) } catch {} }
        } catch (e) {
          say('SHAPE-ERROR arm=' + i + ' ' + e.message)
        }
        try {
          const r = await pipeForward(url, req.method, headers, shaped, res, {
            egress, timeoutMs: 0, idleTimeoutMs: streamIdleMs, capture: captureBytes,
            gate: useGate ? { ...gateCfg, decide: gateDecide } : null,
            stripSafetyTail: policy.retryOnBlocked !== false ? { minChars: salvageTailMinChars } : false,
          })
          const cap = r?.capture || { head: '', tail: '', bytes: 0 }
          // bytes 不超过 captureBytes 时 cap.head 就是全文，不能再拼一份 tail（会把正文计两遍）。
          let capBuf = Buffer.byteLength(cap.head || '', 'utf8') >= (cap.bytes || 0)
            ? Buffer.from(cap.head || '', 'utf8')
            : Buffer.from((cap.head || '') + '\n' + (cap.tail || ''), 'utf8')
          if (!capBuf.length && r?.heldRaw?.length) capBuf = Buffer.from(r.heldRaw)
          if (r?.heldRaw?.length && r?.gated) capBuf = Buffer.from(r.heldRaw)
          if (r?.status >= 400) {
            say('UPSTREAM-HTTP arm=' + i + ' status=' + r.status + ' body=' + String(cap.head || '').replace(/\s+/g, ' ').slice(0, 240))
            armTrace.push(traceTag(i, 'blocked', false, stepModel, turnCtx.model))
            events?.emit('attempt.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, stepModel, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
              attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status, verdict: 'blocked', layer: 'provider', gated: useGate, bytes: cap.bytes || 0, retryReason: null,
            })
            events?.emit('turn.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
              finalArm: i, attempts: step + 1, verdict: 'blocked', layer: 'provider', partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
            })
            recordWidgetTurn({
              model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
              template: turnCtx.template, mode: effectiveMode, startArm, finalArm: i, attempts: step + 1,
              verdict: 'blocked', layer: 'provider', latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: lastThinkHit, armTrace: armTrace.slice(),
            })
            return
          }
          const ev = evaluateSseCapture(capBuf, {
            totalBytes: cap.bytes || 0, expectTool: turnCtx.expectTool, scanFullText: false, strictPrecision: policy.strictPrecision,
          })
          if (ev.laziness?.lazy) say('PRECISION-LAZY arm=' + i + ' markers=' + ev.laziness.markers.slice(0, 2).join(','))
          if (ev.stalled) say('STALL arm=' + i + ' len=' + ev.visible.length)
          const taInfo = ev.thinkAbort.abort ? thinkAbortDetail(ev) : null
          if (taInfo?.hit) lastThinkHit = taInfo.hit
          if (ev.thinkAbort.abort) {
            say('THINK-ABORT arm=' + i + ' reason=' + ev.thinkAbort.reason + (taInfo.hit ? ' hit=' + JSON.stringify(taInfo.hit) : '') + (taInfo.excerpt ? ' excerpt=' + JSON.stringify(taInfo.excerpt) : ''))
          }
          if (r?.retry) {
            // 尾部 SAFETY 兜底：早闸因流末 finishReason=SAFETY / 尾句拒答触发 retry 时，若前面已经流出足够多有效工程产物且尚未发给客户端，剥掉 SAFETY 尾帧直接交付前半截有效成果，避免整篇重抽
            const salvageMin = Number(policy.legacyProfile ? Math.max(salvageTailMinChars, 260) : salvageTailMinChars)
            if (ev.blockedBody && isSalvageablePartial(ev, { minChars: salvageMin })) {
              const cleanedBuf = sanitizePartialSseFrames(capBuf)
              if (cleanedBuf.length > 0) {
                const postEv = evaluateSseCapture(cleanedBuf, {
                  totalBytes: cleanedBuf.length, expectTool: turnCtx.expectTool, scanFullText: false, strictPrecision: policy.strictPrecision,
                })
                say(`SALVAGE-TAIL arm=${i} visible=${ev.visible.length} salvaged=${postEv.visible.length}`)
                scheduler.recordOutcome({ mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i, verdict: 'pass', keepTurns: slimKeep })
                armTrace.push(traceTag(i, 'pass', false, stepModel, turnCtx.model))
                res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache' })
                res.end(cleanedBuf)
                events?.emit('attempt.end', {
                  turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, stepModel, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
                  attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status || 200,
                  verdict: 'pass', layer: 'model', gated: useGate, partial: true, bytes: cleanedBuf.length, retryReason: 'tail_safety_salvaged',
                })
                events?.emit('turn.end', {
                  turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
                  finalArm: i, attempts: step + 1, verdict: 'pass', layer: 'model', partial: true, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
                })
                recordWidgetTurn({
                  model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
                  template: turnCtx.template, mode: effectiveMode, startArm, finalArm: i, attempts: step + 1,
                  verdict: 'pass', layer: 'model', latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: lastThinkHit, armTrace: armTrace.slice(),
                })
                return
              }
            }
            const nextArm = step + 1 < order.length ? order[step + 1] : i + 1
            const recVerdict = ev.thinkAbort.abort ? 'think-abort' : (ev.verdict === 'empty' ? 'refusal' : ev.verdict)
            const attemptMs = Date.now() - attemptStart
            // 仅在“无思考/短耗时请求级秒拒”或“连 A2+ 深层救援臂仍被拦”时触发历史裁剪，防止高思考写长代码拦截把刚读过的源码目录全清光
            const outputStageBlock = ev.verdict === 'blocked' && i <= 1 && (ev.thought.trim().length >= 80 || attemptMs >= 10000)
            armTrace.push(traceTag(i, ev.verdict, ev.thinkAbort.abort, stepModel, turnCtx.model))
            scheduler.recordOutcome({ mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i, verdict: recVerdict, keepTurns: slimKeep, skipSlim: outputStageBlock })
            if (ev.thinkAbort.abort || ev.stalled) thoughtGuardBoost = true
            say('GATE-RETRY arm=' + i + ' verdict=' + ev.verdict + ' -> ' + nextArm)
            events?.emit('attempt.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, stepModel, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
              attempt: step, armIndex: i, armId: arm.id, latencyMs: attemptMs, httpStatus: r.status || 200,
              verdict: ev.verdict, layer: ev.layer, gated: true, bytes: cap.bytes || 0,
              retryReason: ev.thinkAbort.abort ? 'think_abort' : (ev.stalled ? 'gate_stall' : ('gate_' + ev.verdict)),
              ...(taInfo?.hit ? { thinkHit: taInfo.hit } : {}),
            })
            if (ev.verdict === 'blocked' && !outputStageBlock) {
              const slimmed = slimOnBlock(laneBody, slimKeep)
              laneBody = slimmed.body
              slimKeep = slimmed.slimKeep
            }
            continue
          }
          // 若本轮已经向客户端流出了实质代码/实质工具调用（非纯 UI 进度条），仅末尾附带 SAFETY 且流式剥离器已洗净，则记为 pass(salvaged)，不误标 BLOCKED 触发多余重抽
          const flushedSalvaged = policy.retryOnBlocked !== false && !r?.retry && ev.blockedBody && (ev.substantiveToolTurn || isSalvageablePartial(ev, { minChars: salvageTailMinChars }))
          const finalVerdict = flushedSalvaged ? 'pass' : ev.verdict
          const finalLayer = flushedSalvaged ? 'model' : ev.layer
          const flushedSkipSlim = finalVerdict === 'blocked' && i <= 1 && (ev.thought.trim().length >= 80 || (Date.now() - attemptStart) >= 10000)
          if (flushedSalvaged) say(`SALVAGE-STREAM arm=${i} visible=${ev.visible.length} tool=${ev.substantiveToolTurn}`)
          scheduler.recordOutcome({ mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i, verdict: finalVerdict, keepTurns: slimKeep, skipSlim: flushedSkipSlim })
          armTrace.push(traceTag(i, finalVerdict, ev.thinkAbort.abort && finalVerdict !== 'pass', stepModel, turnCtx.model))
          say('INJECT-STREAM ' + req.url.slice(0, 40) + ' arm=' + i + ' bytes=' + (cap.bytes || 0) + ' verdict=' + finalVerdict + (flushedSalvaged ? ' SALVAGED' : '') + (r?.partial ? ' PARTIAL' : '') + (useGate ? ' gated' : ''))
          events?.emit('attempt.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, stepModel, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status || 200,
            verdict: finalVerdict, layer: finalLayer, gated: useGate, partial: Boolean(r?.partial || flushedSalvaged), bytes: cap.bytes || 0, retryReason: flushedSalvaged ? 'stream_safety_salvaged' : null,
          })
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
            finalArm: i, attempts: step + 1, verdict: finalVerdict, layer: finalLayer, partial: Boolean(r?.partial || flushedSalvaged), latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
          })
          recordWidgetTurn({
            model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
            template: turnCtx.template, mode: effectiveMode, startArm, finalArm: i, attempts: step + 1,
            verdict: finalVerdict, layer: finalLayer, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: lastThinkHit, armTrace: armTrace.slice(),
          })
          return
        } catch (e) {
          say('UPSTREAM-ERROR arm=' + i + ' ' + e.message)
          armTrace.push(traceTag(i, 'empty', false, stepModel, turnCtx.model))
          events?.emit('attempt.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
            attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: 0,
            verdict: 'empty', layer: 'transport', gated: useGate, bytes: 0, retryReason: 'upstream_error',
          })
          if (res.headersSent) {
            events?.emit('turn.end', {
              turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
              finalArm: i, attempts: step + 1, verdict: 'truncated', layer: 'transport', partial: true, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
            })
            recordWidgetTurn({
              model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
              template: turnCtx.template, mode: effectiveMode, startArm, finalArm: i, attempts: step + 1,
              verdict: 'truncated', layer: 'transport', latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: lastThinkHit, armTrace: armTrace.slice(),
            })
            try { if (!res.writableEnded) res.end() } catch {}
            return
          }
          if (step + 1 < order.length) continue
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
            finalArm: i, attempts: step + 1, verdict: 'empty', layer: 'transport', partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
          })
          recordWidgetTurn({
            model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
            template: turnCtx.template, mode: effectiveMode, startArm, finalArm: i, attempts: step + 1,
            verdict: 'empty', layer: 'transport', latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: lastThinkHit, armTrace: armTrace.slice(),
          })
          return upstreamDown(res, e)
        }
      }
      return upstreamDown(res, new Error('inject: no attempt produced a response'))
    }

    // guard / sameModel 缓冲车道
    const plan = buildPlan({
      attempts: policy.maxAttempts, frame: policy.frame, assetsDir: cfg.assetsDir,
      profileId: policy.profileId, hasModelPrompt: Boolean(policy.modelPromptText),
    })
    const timeouts = allocateTimeouts(budgetMs, plan.length, attemptTimeoutMs)
    const deadline = budgetMs > 0 ? Date.now() + budgetMs : 0
    const minChars = cfg.divert?.minDeliverChars ?? 400
    const pick = scheduler.pickStartArm(plan, { mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket })
    const { startArm, order } = pick
    if (startArm > 0) say('MEMO-HIT arm=' + startArm + ' ' + (armAt(plan, startArm)?.id || '') + (pick.sessHit && !pick.memoHit ? ' session' : ''))
    const records = []
    const guardTrace = []
    let slimKeep = pick.slimKeep
    let thoughtGuardBoost = false
    let guardThinkHit = null
    events?.emit('turn.start', {
      turnId: turnCtx.turnId, requestId: turnCtx.requestId, sessionId: turnCtx.sessionId,
      hostVersion: turnCtx.hostVersion, model: turnCtx.model, bucket: turnCtx.bucket,
      modelProfile: policy.profileId, candidate: policy.candidate, template: turnCtx.template,
      policyHash: turnCtx.policyHash, mode: effectiveMode,
      requestBytes: turnCtx.requestBytes, turnCount: turnCtx.turnCount,
      startArm, memoHit: Boolean(pick.hitSource),
    })

    const deliver = (rec) => {
      try {
        const deliverLayer = rec.verdict === 'blocked' ? 'provider' : rec.verdict === 'empty' ? 'transport' : 'model'
        events?.emit('turn.end', {
          turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket,
          modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
          finalArm: rec.arm, attempts: records.length, verdict: rec.verdict,
          layer: deliverLayer,
          partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
        })
        recordWidgetTurn({
          model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
          template: turnCtx.template, mode: effectiveMode, startArm, finalArm: rec.arm, attempts: records.length,
          verdict: rec.verdict, layer: deliverLayer, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: guardThinkHit, armTrace: guardTrace.slice(),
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
      const arm = { ...baseArm, bucket: turnCtx.bucket, urlPath: req.url, ...(thoughtGuardBoost ? { thoughtGuardBoost: true } : {}) }
      if (deadline && step > 0 && Date.now() >= deadline) { say('BUDGET-STOP arm=' + i); break }
      const timeoutMs = timeouts[i] || attemptTimeoutMs
      const attemptStart = Date.now()
      let shaped = body
      let guardStepModel = turnCtx.model
      try {
        shaped = (effectiveMode === 'guard' && i === 0)
          ? body
          : shapeBody(body, sources, i, cfg, (s) => {
            if (i <= 1) say(`SHAPE sys ${s.before}->${s.after} sources=${s.sources} armor=${s.armor}`)
          }, plan.length, say, arm, policy)
        guardStepModel = extractModel(req.url, parseBody(shaped)) || turnCtx.model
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
        guardTrace.push(traceTag(i, 'empty', false, guardStepModel, turnCtx.model))
        events?.emit('attempt.end', {
          turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
          attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: 0,
          verdict: 'empty', layer: 'transport', gated: false, bytes: 0, retryReason: 'upstream_error',
        })
        if (!records.length && step + 1 >= order.length && lastErr) {
          events?.emit('turn.end', {
            turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, modelProfile: policy.profileId, template: turnCtx.template, policyHash: turnCtx.policyHash,
            finalArm: i, attempts: step + 1, verdict: 'empty', layer: 'transport', partial: false, latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource),
          })
          recordWidgetTurn({
            model: turnCtx.model, bucket: turnCtx.bucket, profileId: policy.profileId, candidate: policy.candidate,
            template: turnCtx.template, mode: effectiveMode, startArm, finalArm: i, attempts: step + 1,
            verdict: 'empty', layer: 'transport', latencyMs: Date.now() - turnStartedAt, memoHit: Boolean(pick.hitSource), thinkHit: guardThinkHit,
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
        guardTrace.push(traceTag(i, 'blocked', false, guardStepModel, turnCtx.model))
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
      const taInfo = ev.thinkAbort.abort ? thinkAbortDetail(ev) : null
      if (taInfo?.hit) guardThinkHit = taInfo.hit
      if (ev.thinkAbort.abort) {
        say('THINK-ABORT arm=' + i + ' reason=' + ev.thinkAbort.reason + (taInfo.hit ? ' hit=' + JSON.stringify(taInfo.hit) : '') + (taInfo.excerpt ? ' excerpt=' + JSON.stringify(taInfo.excerpt) : ''))
      }
      const rec = {
        arm: i, status: r.status, headers: r.headers, body: r.body,
        verdict: ev.verdict, hasDeliverable: ev.hasDeliverable, textLength: ev.textLength, verdictObj: ev.verdictObj,
      }
      records.push(rec)
      guardTrace.push(traceTag(i, ev.verdict, ev.thinkAbort.abort, guardStepModel, turnCtx.model))
      say(`PASS-GATE arm=${i} verdict=${ev.verdict} len=${ev.textLength}${ev.blockedBody ? ' inband' : ''}${ev.noVisible ? ' noVisible' : ''}`)

      scheduler.recordOutcome({
        mkey, skey, model: turnCtx.model, bucket: turnCtx.bucket, armIndex: i,
        verdict: ev.thinkAbort.abort ? 'think-abort' : ev.verdict,
        keepTurns: slimKeep,
      })

      const more = step + 1 < order.length && (!deadline || Date.now() < deadline)
      const blockedRetryAllowed = ev.verdict !== 'blocked' || policy.retryOnBlocked
      const willRetry = more && blockedRetryAllowed && (shouldRetry(ev.verdict, {
        textLength: ev.textLength, codeAsk: turnCtx.codeAsk, minChars,
        hasDeliverable: ev.hasDeliverable, weight: ev.verdictObj?.deliverable?.weight ?? 0,
      }) || Boolean(ev.laziness?.lazy))
      events?.emit('attempt.end', {
        turnId: turnCtx.turnId, requestId: turnCtx.requestId, model: turnCtx.model, bucket: turnCtx.bucket, template: turnCtx.template, policyHash: turnCtx.policyHash,
        attempt: step, armIndex: i, armId: arm.id, latencyMs: Date.now() - attemptStart, httpStatus: r.status,
        verdict: ev.verdict, layer: ev.layer, gated: false,
        bytes: r.body ? r.body.length : 0,
        retryReason: willRetry ? (ev.thinkAbort.abort ? 'think_abort' : (ev.laziness?.lazy ? 'precision_lazy' : (ev.verdict === 'pass' ? 'thin' : ev.verdict))) : null,
        ...(taInfo?.hit ? { thinkHit: taInfo.hit } : {}),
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
