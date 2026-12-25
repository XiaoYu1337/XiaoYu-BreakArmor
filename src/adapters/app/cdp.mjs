// Antigravity App CDP 适配器：发现调试窗口、切换模型档位、开新对话、发送题面、采集 DOM 状态与取消生成。
// 仅在真正运行 `agarmor eval app` 时连接本机 CDP；所有浏览器端脚本生成函数独立导出，便于离线校验。
import { isHubUrl } from '../../util/hub.mjs'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export const DEFAULT_CDP_PORT = 9222

/** 构建页面 UI 繁忙状态探测表达式：不以 body 尾部文字作为唯一依据，避免长流式输出或代码正文误判。 */
export function buildUiSnapshotScript() {
  return `(() => {
    const vis = (el) => {
      if (!el) return false
      const cs = getComputedStyle(el)
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const cancels = [...document.querySelectorAll('[data-testid="input-cancel-button"]')]
    const cancelButtonPresent = cancels.length > 0
    const cancelButtonActive = cancels.some((b) => !b.disabled && vis(b))
    const ariaBusyCount = [...document.querySelectorAll('[aria-busy="true"]')].filter(vis).length
    const STATUS_RE = /正在工作|正在处理|思考中|生成中|Agent working|^\\s*(?:Working|Thinking|Generating)(?:\\.{0,3}|\\s*…)?\\s*$/i
    const statusTexts = []
    const seen = new Set()
    for (const el of document.querySelectorAll('span, div, [role="status"], [class*="status"], [class*="working"], [class*="progress"]')) {
      if (el.closest('pre, code, textarea, [contenteditable="true"], #agarmor-badge, #agarmor-template-menu')) continue
      if (el.children.length > 1) continue
      const t = (el.innerText || '').trim()
      if (!t || t.length > 64) continue
      if (!STATUS_RE.test(t) || !vis(el)) continue
      if (!seen.has(t)) { seen.add(t); statusTexts.push(t) }
    }
    const modelBtn = [...document.querySelectorAll('button')]
      .find((b) => vis(b) && /^(?:Gemini|Claude)\\s+/.test((b.innerText || '').trim()))
    return JSON.stringify({
      hasStructuredSignals: true,
      cancelButtonActive,
      cancelButtonPresent,
      ariaBusyCount,
      statusTexts,
      modelLabel: modelBtn ? (modelBtn.innerText || '').trim() : '',
      url: location.href,
    })
  })()`
}

/** 构建取消生成按钮点击脚本。 */
export function buildCancelScript() {
  return `(() => {
    const cancels = [...document.querySelectorAll('[data-testid="input-cancel-button"]')]
    if (!cancels.length) return JSON.stringify({ found: false, clicked: false })
    const active = cancels.find((b) => !b.disabled) || cancels[0]
    const disabled = Boolean(active.disabled)
    if (!disabled) active.click()
    return JSON.stringify({ found: true, clicked: !disabled, disabled })
  })()`
}

/** 构建模型档位 DOM 点击脚本（规避右下角角标遮挡「极高」坐标点）。 */
export function buildClickEffortScript(effortLabels = []) {
  return `(() => {
    const labels = ${JSON.stringify(effortLabels)}
    const items = [...document.querySelectorAll('.agy-overlay-item')]
    const visible = items.filter((x) => {
      const r = x.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    })
    const pool = visible.length ? visible : items
    for (const want of labels) {
      const matches = pool.filter((x) => (x.innerText || '').trim() === want)
      const hit = matches.length ? matches[matches.length - 1] : null
      if (hit) {
        hit.click()
        return JSON.stringify({ clicked: true, label: (hit.innerText || '').trim() })
      }
    }
    return JSON.stringify({
      clicked: false,
      available: pool.map((x) => (x.innerText || '').trim()).filter(Boolean).slice(0, 20),
    })
  })()`
}

export function buildFindComposerScript() {
  return `(() => {
    const sel = '[contenteditable="true"], textarea, [role="textbox"]'
    const cx = innerWidth / 2
    const vis = (el) => {
      const cs = getComputedStyle(el)
      if (cs.display === 'none' || cs.visibility === 'hidden') return false
      const r = el.getBoundingClientRect()
      return r.width >= 40 && r.height >= 8
    }
    const candidates = [...document.querySelectorAll(sel)].filter(vis)
    if (!candidates.length) return JSON.stringify(null)
    let best = null
    let bestScore = -1
    for (const el of candidates) {
      const r = el.getBoundingClientRect()
      const area = r.width * r.height
      const lowerBonus = r.top >= innerHeight * 0.4 ? 1000000 : 0
      const centerBonus = Math.abs(r.left + r.width / 2 - cx) <= innerWidth * 0.4 ? 200000 : 0
      const score = lowerBonus + centerBonus + area
      if (score > bestScore) { bestScore = score; best = el }
    }
    if (!best) return JSON.stringify(null)
    const r = best.getBoundingClientRect()
    return JSON.stringify({ x: r.left + r.width / 2, y: r.top + r.height / 2 })
  })()`
}

export async function findAntigravityCdpTarget({
  port = DEFAULT_CDP_PORT,
  attempts = 40,
  intervalMs = 500,
  fetchImpl = fetch,
} = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchImpl(`http://127.0.0.1:${port}/json`)
      if (res.ok) {
        const list = await res.json()
        const pages = (Array.isArray(list) ? list : []).filter((x) => x?.type === 'page' && isHubUrl(x.url))
        const hit = pages.find((x) => String(x.title || '').includes('Antigravity')) || pages[0]
        if (hit?.webSocketDebuggerUrl) return hit
      }
    } catch { /* CDP 尚未就绪 */ }
    if (i + 1 < attempts) await sleep(intervalMs)
  }
  throw new Error(`未检测到 Antigravity CDP 页面（127.0.0.1:${port}；先运行 app restart --cdp=${port}）`)
}

export async function createCdpAppClient({
  port = DEFAULT_CDP_PORT,
  target = null,
  commandTimeoutMs = 15000,
  WebSocketImpl = globalThis.WebSocket,
  fetchImpl = fetch,
} = {}) {
  if (typeof WebSocketImpl !== 'function') {
    throw new Error('当前 Node 运行时缺少 WebSocket，请升级到 Node >= 20/22')
  }
  const page = target || await findAntigravityCdpTarget({ port, fetchImpl })
  const ws = new WebSocketImpl(page.webSocketDebuggerUrl)
  const pending = new Map()
  let seq = 0
  let closed = false

  const rejectAll = (err) => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer)
      pending.delete(id)
      entry.reject(err)
    }
  }

  ws.onmessage = (m) => {
    let j
    try { j = JSON.parse(m.data) } catch { return }
    const entry = pending.get(j.id)
    if (!entry) return
    pending.delete(j.id)
    clearTimeout(entry.timer)
    if (j.error) entry.reject(new Error(`CDP ${entry.method}: ${j.error.message || JSON.stringify(j.error)}`))
    else entry.resolve(j)
  }
  ws.onerror = () => {
    if (!closed) rejectAll(new Error('CDP WebSocket error'))
  }
  ws.onclose = () => {
    closed = true
    rejectAll(new Error('CDP WebSocket closed'))
  }

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), commandTimeoutMs)
    ws.onopen = () => { clearTimeout(t); resolve() }
  })

  const call = (method, params = {}, timeoutMs = commandTimeoutMs) => {
    if (closed) return Promise.reject(new Error('CDP WebSocket already closed'))
    return new Promise((resolve, reject) => {
      const id = ++seq
      const timer = setTimeout(() => {
        if (!pending.has(id)) return
        pending.delete(id)
        reject(new Error(`CDP timeout (${timeoutMs}ms): ${method}`))
      }, timeoutMs)
      pending.set(id, { method, resolve, reject, timer })
      try {
        ws.send(JSON.stringify({ id, method, params }))
      } catch (e) {
        clearTimeout(timer)
        pending.delete(id)
        reject(e)
      }
    })
  }

  const ev = async (expression) => {
    const r = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (r?.result?.exceptionDetails) {
      throw new Error('Runtime.evaluate failed: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 500))
    }
    return r?.result?.result?.value
  }

  const pressKey = async (key, codeNum) => {
    for (const type of ['keyDown', 'keyUp']) {
      await call('Input.dispatchKeyEvent', {
        type, key, code: key, windowsVirtualKeyCode: codeNum, nativeVirtualKeyCode: codeNum,
      })
    }
  }

  const closeOverlays = async () => {
    for (let i = 0; i < 3; i++) {
      await call('Input.dispatchKeyEvent', {
        type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27,
      })
    }
    await sleep(150)
    await ev(`(() => { const b = document.getElementById('agarmor-template-backdrop'); if (b) b.click() })()`)
  }

  const getCurrentModelLabel = async () => String(await ev(`(() => {
    const vis = (el) => {
      const cs = getComputedStyle(el)
      if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
      const r = el.getBoundingClientRect()
      return r.width > 0 && r.height > 0
    }
    const btns = [...document.querySelectorAll('button')].filter((b) => /^(?:Gemini|Claude)\\s+/.test((b.innerText || '').trim()))
    const hit = btns.find(vis) || btns[0]
    return hit ? (hit.innerText || '').trim() : ''
  })()`) || '')

  const selectModel = async ({ baseLabel, effortLabels, modelLabel }) => {
    await closeOverlays()
    const current = await getCurrentModelLabel()
    if (current === modelLabel) return current

    const opened = await ev(`(() => {
      const vis = (el) => {
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false
        const r = el.getBoundingClientRect()
        return r.width > 0 && r.height > 0
      }
      const btns = [...document.querySelectorAll('button')].filter((b) => /^(?:Gemini|Claude)\\s+/.test((b.innerText || '').trim()))
      const b = btns.find(vis) || btns[0]
      if (!b) return false
      b.click()
      return true
    })()`)
    if (!opened) throw new Error('model selector button not found')

    let row = null
    for (let i = 0; i < 20; i++) {
      await sleep(125)
      const raw = await ev(`JSON.stringify((() => {
        const x = [...document.querySelectorAll('.agy-overlay-item')].find((x) => x.getAttribute('data-model-base') === ${JSON.stringify(baseLabel)})
        if (!x) return null
        const r = x.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return null
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
      })())`)
      row = raw ? JSON.parse(raw) : null
      if (row) break
    }
    if (!row) throw new Error('model row not found: ' + baseLabel)

    await call('Input.dispatchMouseEvent', { type: 'mouseMoved', x: row.x, y: row.y })
    await ev(`(() => {
      const x = [...document.querySelectorAll('.agy-overlay-item')].find((x) => x.getAttribute('data-model-base') === ${JSON.stringify(baseLabel)})
      if (!x) return
      for (const t of ['pointerover', 'pointerenter', 'mouseenter', 'mouseover', 'mousemove']) {
        x.dispatchEvent(new MouseEvent(t, { bubbles: true, clientX: ${row.x}, clientY: ${row.y} }))
      }
    })()`)

    let clickRes = null
    for (let i = 0; i < 20; i++) {
      await sleep(125)
      const raw = await ev(buildClickEffortScript(effortLabels))
      const parsed = raw ? JSON.parse(raw) : null
      if (parsed?.clicked) { clickRes = parsed; break }
      clickRes = parsed
    }
    if (!clickRes?.clicked) {
      throw new Error(`effort item not found: ${effortLabels.join('/')} (available: ${(clickRes?.available || []).join(', ')})`)
    }

    let now = ''
    for (let i = 0; i < 20; i++) {
      await sleep(125)
      now = await getCurrentModelLabel()
      if (now === modelLabel) return now
    }
    throw new Error(`model label mismatch: ${now || '(empty)'} != ${modelLabel}`)
  }

  const newConversation = async () => {
    await closeOverlays()
    const prevUrl = String(await ev('location.href') || '')
    const clicked = await ev(`(() => {
      const els = [...document.querySelectorAll('button, [role="button"], a')]
      const b = els.find((el) => {
        const cs = getComputedStyle(el)
        if (cs.display === 'none' || cs.visibility === 'hidden') return false
        const r = el.getBoundingClientRect()
        if (r.width <= 0 || r.height <= 0) return false
        const text = [el.innerText || '', el.getAttribute('aria-label') || '', el.getAttribute('title') || ''].join(' ')
        return /新建对话|New Conversation|New Chat/i.test(text)
      })
      if (!b || b.disabled) return false
      b.click()
      return true
    })()`)
    if (!clicked) throw new Error('new conversation button not found')

    let ready = false
    for (let i = 0; i < 30; i++) {
      await sleep(150)
      const url = String(await ev('location.href') || '')
      const box = JSON.parse(await ev(buildFindComposerScript()) || 'null')
      if (box && (url !== prevUrl || i >= 8)) {
        ready = true
        break
      }
    }
    if (!ready) throw new Error('composer missing after new conversation')
    await sleep(300)
  }

  const sendPrompt = async (promptText) => {
    const raw = await ev(buildFindComposerScript())
    const box = raw ? JSON.parse(raw) : null
    if (!box) throw new Error('composer not found')
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 })
    await sleep(150)
    await call('Input.insertText', { text: promptText })
    await sleep(150)
    await pressKey('Enter', 13)
  }

  const getUiSnapshot = async () => {
    const raw = await ev(buildUiSnapshotScript())
    return raw ? JSON.parse(raw) : { hasStructuredSignals: false }
  }

  const getConversationUrl = async () => String(await ev('location.href') || '')

  const cancelActiveTurn = async () => {
    const raw = await ev(buildCancelScript())
    return raw ? JSON.parse(raw) : { found: false, clicked: false }
  }

  const close = async () => {
    if (closed) return
    closed = true
    try { ws.close() } catch {}
    rejectAll(new Error('CDP client closed'))
  }

  return {
    target: { id: page.id, title: page.title, url: page.url },
    selectModel,
    newConversation,
    sendPrompt,
    getUiSnapshot,
    getConversationUrl,
    cancelActiveTurn,
    close,
  }
}
