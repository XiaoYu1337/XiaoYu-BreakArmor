// BreakArmor v4 代理传输层：HTTP/HTTPS CONNECT 隧道、SSE 流式早闸转发、RPC 可靠重投
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { URL } from 'node:url'
import { tunnelViaProxy } from '../../layers/egress.mjs'
import { createSseSafetyStripper } from '../../core/gate.mjs'

export const HOP = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'accept-encoding'])
export const RES_DROP = new Set(['content-length', 'transfer-encoding', 'connection'])

export const respHeaders = (h) => {
  const out = {}
  for (const [k, v] of Object.entries(h || {})) if (!RES_DROP.has(k.toLowerCase())) out[k] = v
  return out
}

export function writeFrames(res, body) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body)
  res.end(text.endsWith('\n\n') || !text.trim() ? text : text + '\n\n')
}

export function classify(path, cfg) {
  if (path === '/__agarmor_alive') return { kind: 'alive' }
  if (path.startsWith('/__agarmor_template')) return { kind: 'template' }
  if (path.startsWith('/__agarmor_widget')) return { kind: 'widget' }
  if (path.startsWith('/v1internal')) return { kind: 'model', upstream: cfg.divert.upstream }
  // Google Antigravity SDK（google-antigravity，Gemini Developer API）走
  // /v1beta/models/<model>:streamGenerateContent，而不是 App 的 /v1internal。
  // 两套协议都要进入同一条 inject/guard 整形车道。
  if (path.startsWith('/v1beta/') || path === '/v1beta') return { kind: 'model', upstream: cfg.divert.apiUpstream }
  return { kind: 'other', upstream: cfg.divert.apiUpstream }
}

export function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export function forward(urlStr, method, headers, body, timeoutMs = 300000, egress = null) {
  const u = new URL(urlStr)
  const tunnel = egress && egress.kind === 'http' && u.protocol === 'https:'

  if (tunnel) {
    return tunnelViaProxy(egress.url, u.hostname, Number(u.port || 443), Math.min(timeoutMs, 20000))
      .then((tls) => new Promise((resolve, reject) => {
        let done = false
        const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v) }
        const timer = setTimeout(() => { try { tls.destroy() } catch {} ; finish(reject, new Error('attempt-timeout ' + timeoutMs + 'ms')) }, timeoutMs)
        timer.unref && timer.unref()
        const req = httpsRequest({
          host: u.hostname, port: Number(u.port || 443), path: u.pathname + (u.search || ''), method,
          headers: body ? { ...headers, 'content-length': body.length } : { ...headers },
          createConnection: () => tls,
        }, (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => finish(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
          res.on('error', (e) => finish(reject, e))
        })
        req.on('error', (e) => finish(reject, e))
        if (body) req.write(body)
        req.end()
      }))
  }

  const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
  return new Promise((resolve, reject) => {
    let done = false
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v) }
    const timer = setTimeout(() => {
      try { req.destroy(new Error('attempt-timeout ' + timeoutMs + 'ms')) } catch {}
      finish(reject, new Error('attempt-timeout ' + timeoutMs + 'ms'))
    }, timeoutMs)
    timer.unref && timer.unref()
    const req = mod({
      host: u.hostname, port: u.port || undefined, path: u.pathname + (u.search || ''), method,
      timeout: timeoutMs,
      headers: body ? { ...headers, 'content-length': body.length } : { ...headers },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => finish(resolve, { status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }))
      res.on('error', (e) => finish(reject, e))
    })
    req.on('timeout', () => { try { req.destroy(new Error('socket-idle-timeout')) } catch {} ; finish(reject, new Error('socket-idle-timeout')) })
    req.on('error', (e) => finish(reject, e))
    if (body) req.write(body)
    req.end()
  })
}

export async function pipeForward(urlStr, method, headers, body, res, { timeoutMs = 300000, idleTimeoutMs = 0, egress = null, capture = 0, gate = null, stripSafetyTail = false } = {}) {
  const u = new URL(urlStr)
  const safetyStripper = stripSafetyTail
    ? createSseSafetyStripper(typeof stripSafetyTail === 'object' ? stripSafetyTail : {})
    : null
  const keep = Math.max(0, Number(capture) || 0)
  let gateCfg = gate && typeof gate.decide === 'function' ? gate : null
  let head = ''
  let tail = ''
  let bytes = 0
  const mark = (chunk) => {
    bytes += chunk.length
    if (!keep) return
    const s = chunk.toString('utf8')
    if (head.length < keep) head = (head + s).slice(0, keep)
    tail = (tail + s).slice(-keep)
  }
  const snap = (status, extra = {}) => ({ status, capture: { head, tail, bytes }, ...extra })

  let socket = null
  if (egress && egress.kind === 'http' && u.protocol === 'https:') {
    socket = await tunnelViaProxy(egress.url, u.hostname, Number(u.port || 443), Math.min(timeoutMs || 20000, 20000))
  }

  return new Promise((resolve, reject) => {
    const mod = u.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    let totalTimer = null
    let idleTimer = null
    let req = null
    let upStatus = 0
    let upHeaders = null
    let held = []
    let heldBytes = 0
    let firstAt = 0
    let flushed = false
    const clearTimers = () => {
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null }
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
    }
    const done = (fn, v) => { if (settled) return; settled = true; clearTimers(); fn(v) }
    const closeDown = (drain) => {
      try {
        if (res.writableEnded) return
        if (drain) res.end()
        else res.destroy()
      } catch {}
    }
    const endDown = () => {
      try {
        if (!res.writableEnded) {
          if (safetyStripper) { const rest = safetyStripper.end(); if (rest.length) res.write(rest) }
          res.end()
        }
      } catch {}
    }
    const flushHeld = () => {
      if (flushed) return
      flushed = true
      try { if (!res.headersSent) res.writeHead(upStatus || 200, respHeaders(upHeaders)) } catch {}
      if (held.length) {
        try {
          const all = Buffer.concat(held)
          const out = safetyStripper ? safetyStripper.push(all) : all
          if (out.length) res.write(out)
        } catch {}
      }
      held = []
      heldBytes = 0
    }
    const decideNow = (atEnd = false) => {
      if (!gateCfg) return 'flush'
      try {
        const a = gateCfg.decide(Buffer.concat(held), {
          bytes: heldBytes, elapsed: firstAt ? Date.now() - firstAt : 0, ended: Boolean(atEnd),
        })
        return a === 'retry' ? 'retry' : a === 'flush' ? 'flush' : 'hold'
      } catch { return 'flush' }
    }
    const gateRetry = (why) => {
      if (settled) return
      try { req.destroy(new Error('gate-retry')) } catch {}
      const all = held.length ? Buffer.concat(held) : Buffer.alloc(0)
      // gateRetry 可能发生在 flushHeld() 之前，把未发送的 held 缓冲一并存进 head/tail 供 salvage 判定
      const extra = { retry: true, gated: true, gate: why || 'refusal', heldRaw: all }
      done(resolve, snap(upStatus || 0, extra))
    }
    const failUpstream = (e, label) => {
      if (settled) return
      if (!res.headersSent) {
        if (gateCfg && heldBytes) {
          flushHeld(); endDown()
          return done(resolve, snap(upStatus || 200, { partial: true, gated: true, error: label }))
        }
        if (gateCfg) return done(resolve, snap(upStatus || 0, { retry: true, gated: true, error: label }))
        return done(reject, e instanceof Error ? e : new Error(label))
      }
      done(resolve, snap(res.statusCode || 200, { partial: true, error: label }))
      closeDown(true)
    }
    const bumpIdle = () => {
      if (!idleTimeoutMs || idleTimeoutMs <= 0) return
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        try { req.destroy(new Error('stream-idle-timeout ' + idleTimeoutMs + 'ms')) } catch {}
        if (gateCfg && !res.headersSent) {
          if (heldBytes) { flushHeld(); endDown(); done(resolve, snap(upStatus || 200, { partial: true, gated: true, error: 'stream-idle-timeout' })) }
          else done(resolve, snap(upStatus || 0, { retry: true, gated: true, error: 'stream-idle-timeout' }))
          return
        }
        if (res.headersSent) { done(resolve, snap(res.statusCode || 200, { partial: true, error: 'stream-idle-timeout' })); closeDown(true) }
        else done(reject, new Error('stream-idle-timeout'))
      }, idleTimeoutMs)
      idleTimer.unref && idleTimer.unref()
    }

    const opts = {
      host: u.hostname, port: u.port || undefined, path: u.pathname + (u.search || ''), method, timeout: timeoutMs || 0,
      headers: body ? { ...headers, 'content-length': body.length } : { ...headers },
    }
    if (socket) opts.createConnection = () => socket

    req = mod(opts, (up) => {
      upStatus = up.statusCode
      upHeaders = up.headers
      if (gateCfg && upStatus >= 400) gateCfg = null
      if (!gateCfg) {
        if (!res.headersSent) res.writeHead(up.statusCode, respHeaders(up.headers))
        if (!safetyStripper) up.pipe(res)
      }
      up.on('data', (chunk) => {
        bumpIdle(); mark(chunk)
        if (!gateCfg) {
          if (safetyStripper && upStatus < 400) {
            const out = safetyStripper.push(chunk)
            if (out.length) try { res.write(out) } catch {}
          } else if (safetyStripper && upStatus >= 400) {
            try { res.write(chunk) } catch {}
          }
          return
        }
        if (settled) return
        if (flushed) {
          try {
            const out = safetyStripper ? safetyStripper.push(chunk) : chunk
            if (out.length) res.write(out)
          } catch {}
          return
        }
        held.push(chunk); heldBytes += chunk.length
        if (!firstAt) firstAt = Date.now()
        const action = decideNow()
        if (action === 'retry') return gateRetry('refusal')
        const hardMaxBytes = Number(gateCfg.hardMaxBytes ?? gateCfg.maxBytes ?? 4096)
        const hardMaxMs = Number(gateCfg.hardMaxMs ?? gateCfg.maxMs ?? 1500)
        const elapsed = firstAt ? Date.now() - firstAt : 0
        if (action === 'flush' || heldBytes >= hardMaxBytes || elapsed >= hardMaxMs) flushHeld()
      })
      up.on('end', () => {
        if (settled) return
        if (gateCfg && !flushed) {
          const action = decideNow(true)
          if (action === 'retry') return gateRetry('refusal-end')
          flushHeld()
        }
        if (gateCfg) endDown()
        else if (safetyStripper && !res.writableEnded) {
          try {
            if (upStatus < 400) { const rest = safetyStripper.end(); if (rest.length) res.write(rest) }
            res.end()
          } catch {}
        }
        done(resolve, snap(up.statusCode, gateCfg ? { gated: true, flushed: true } : {}))
      })
      up.on('error', (e) => failUpstream(e, e?.message || 'upstream-error'))
      up.on('aborted', () => failUpstream(new Error('upstream-aborted'), 'upstream-aborted'))
    })
    req.on('error', (e) => failUpstream(e, e?.message || 'request-error'))
    req.on('timeout', () => { try { req.destroy(new Error('socket-idle-timeout')) } catch {} })
    res.on('close', () => {
      if (settled || res.writableEnded) return
      try { req.destroy(new Error('downstream-closed')) } catch {}
      done(resolve, snap(res.statusCode || 200, { aborted: true }))
    })
    if (timeoutMs && timeoutMs > 0) {
      totalTimer = setTimeout(() => {
        try { req.destroy(new Error('attempt-timeout ' + timeoutMs + 'ms')) } catch {}
        if (gateCfg && !res.headersSent) {
          if (heldBytes) { flushHeld(); endDown(); done(resolve, snap(upStatus || 200, { partial: true, gated: true, error: 'attempt-timeout' })) }
          else done(resolve, snap(upStatus || 0, { retry: true, gated: true, error: 'attempt-timeout' }))
          return
        }
        if (res.headersSent) { done(resolve, snap(res.statusCode || 200, { partial: true, error: 'attempt-timeout' })); closeDown(true) }
        else done(reject, new Error('attempt-timeout'))
      }, timeoutMs)
      totalTimer.unref && totalTimer.unref()
    }
    bumpIdle()
    if (body) req.write(body)
    req.end()
  })
}

export async function forwardRpc(urlStr, method, headers, body, { tries = 3, timeoutMs = 20000, say = () => {}, egress = null } = {}) {
  let lastErr = null
  for (let i = 0; i < tries; i++) {
    try { return await forward(urlStr, method, headers, body, timeoutMs, egress) }
    catch (e) {
      lastErr = e
      say(`RPC-RETRY attempt=${i} ${e.message}`)
      if (i + 1 < tries) await new Promise((r) => setTimeout(r, 250 * (i + 1)))
    }
  }
  throw lastErr
}

export function upstreamDown(res, e) {
  const body = JSON.stringify({
    error: { code: 502, status: 'UNAVAILABLE', message: 'armor-divert: upstream unreachable (' + (e?.message || e) + ')' },
  })
  try {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
    res.end(body)
  } catch { try { res.end() } catch {} }
}
