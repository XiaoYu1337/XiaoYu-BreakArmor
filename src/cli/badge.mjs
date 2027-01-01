// badge：查/当场推角标。push 走 CDP，只用于"现在就想看到"，正本仍在 asar 里
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { BADGE_JS, badgeJsFor, MARK, TEXT as BADGE_TEXT } from '../layers/badge.mjs'
import { HUB_RE } from '../util/hub.mjs'
import { openAsar, readEntry } from '../host/asar/read.mjs'
import { existsSync } from 'node:fs'

const CDP = (cfg) => cfg.badge?.cdp || 9222
const HUB = new RegExp(HUB_RE)

async function pages() {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP({})}/json`)).json()
    return list.filter((t) => t.type === 'page' && HUB.test(String(t.url)))
  } catch { return null }
}

function evaluate(target, expression) {
  return new Promise((resolve) => {
    const ws = new WebSocket(target.webSocketDebuggerUrl)
    const done = (v) => { try { ws.close() } catch {} ; resolve(v) }
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }))
    ws.onmessage = (m) => { const j = JSON.parse(m.data); if (j.id === 1) done(j.result?.result?.value) }
    setTimeout(() => done('timeout'), 6000)
  })
}

export async function run(cfg, { flags, opts, rest }) {
  const sub = rest[0] || 'status'
  const inAsar = existsSync(cfg.asarPath)
    ? (readEntry(openAsar(cfg.asarPath), '/dist/main.js')?.toString('utf8') || '').includes(MARK)
    : false

  if (sub === 'status') {
    const ps = await pages()
    const out = { inAsar, cdp: ps ? CDP(cfg) : null, pages: [] }
    for (const p of ps || []) {
      out.pages.push({ url: p.url, found: await evaluate(p, `!!document.getElementById('agarmor-badge')`) })
    }
    if (flags.json) { console.log(JSON.stringify(out, null, 2)); return EXIT.OK }
    log.raw('asar 内已装: ' + (inAsar ? '是' : '否'))
    if (!ps) log.raw('CDP 未开（要现场核对用 app restart --cdp=9222）')
    for (const p of out.pages) log.raw(`  ${p.found ? '有' : '无'}  ${p.url.slice(0, 60)}`)
    return EXIT.OK
  }

  if (sub === 'push') {
    const ps = await pages()
    if (!ps) { log.error('CDP 未开：先 app restart --cdp=9222'); return EXIT.ACTION }
    if (!ps.length) { log.warn('没有可注入的页面'); return EXIT.ACTION }
    for (const p of ps) {
      await evaluate(p, badgeJsFor(cfg))
      const ok = await evaluate(p, `!!document.getElementById('agarmor-badge')`)
      log[ok ? 'ok' : 'warn'](`${ok ? '已注入' : '注入后仍找不到'}  ${p.url.slice(0, 60)}`)
    }
    return EXIT.OK
  }

  if (sub === 'check') {
    const ps = await pages()
    const cdpOpen = ps !== null
    const out = { inAsar, cdp: cdpOpen ? CDP(cfg) : null, cdpOpen, skippedDom: false, pages: [], pass: false }
    for (const p of ps || []) {
      const raw = await evaluate(p, `(async () => {
        const d0 = document.getElementById('agarmor-badge')
        if (!d0) return JSON.stringify({ has: false })
        await new Promise((r) => setTimeout(r, 700)) // 等入场动画结束，避免 transform 影响命中判定
        const d = document.getElementById('agarmor-badge')
        if (!d) return JSON.stringify({ has: false, vanished: true })
        const r = d.getBoundingClientRect(), cs = getComputedStyle(d)
        const inside = r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight
        const at = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        const titleEl = d.querySelector('.ag-title')
        const titleText = String((titleEl ? titleEl.textContent : d.textContent) || '').trim()
        return JSON.stringify({ has: true, rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
                 inside, covered: at !== d && !d.contains(at), visible: cs.visibility === 'visible' && Number(cs.opacity) > 0.3,
                 text: d.textContent, titleText, collapsed: d.classList.contains('ag-collapsed') })
      })()`)
      let parsed = {}
      try { parsed = JSON.parse(raw) } catch { parsed = { err: String(raw) } }
      out.pages.push({ url: p.url, ...parsed })
    }
    const skipDom = Boolean(inAsar) && (!cdpOpen || out.pages.length === 0)
    out.skippedDom = skipDom
    const badgeTextOk = (p) => String(p.titleText || p.text || '').trim() === BADGE_TEXT || Boolean(p.collapsed && p.has)
    out.pass = Boolean(inAsar) && !skipDom &&
      out.pages.every((p) => p.has && p.inside && !p.covered && p.visible && badgeTextOk(p))
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2))
      return out.pass ? EXIT.OK : (skipDom ? EXIT.SKIP : EXIT.ACTION)
    }
    log.raw('asar 内已装: ' + (inAsar ? '是' : '否'))
    if (skipDom) {
      log.raw(cdpOpen
        ? '未检测到 Hub 窗口（已验证 asar 注入在位，跳过页面 DOM 探测）'
        : 'CDP 未开（普通启动默认无 9222 调试口，跳过页面 DOM 探测；现场核对可用 app restart --cdp=9222）')
      log.raw('角标自检 SKIP (asar已装)')
      return EXIT.SKIP
    }
    for (const p of out.pages) {
      const state = p.has
        ? (p.inside && !p.covered && p.visible && badgeTextOk(p)
          ? '可见'
          : `异常 inside=${p.inside} covered=${p.covered} visible=${p.visible} title=${JSON.stringify(p.titleText || p.text)}`)
        : '缺失'
      log.raw(`  ${state}  ${p.url.slice(0, 60)}${p.rect ? '  rect=' + p.rect.join(',') : ''}`)
    }
    log.raw(out.pass ? '角标自检 PASS' : '角标自检 FAIL')
    return out.pass ? EXIT.OK : EXIT.ACTION
  }

  log.error('badge <status|push|check>')
  return EXIT.FATAL
}
