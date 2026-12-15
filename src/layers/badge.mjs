// 角标 + 背景水印：往 Electron 主进程塞一段「页面每次加载后注入 UI」的代码
//
// 为什么不走 CDP：宿主默认不开 9222，开还要改快捷方式。主进程的
// web-contents-created / did-finish-load 是现成钩子，不需要外部端口。
//
// 抗丢失（踩过）：只挂一次 did-finish-load，SPA 重渲染或刷新就没了。
// 现在四重时机 + 5 次轮询补插，且对"钩子注册前就已经开着的窗口"也补一遍。
import { readEntry } from '../host/asar/read.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HUB_RE } from '../util/hub.mjs'

export { HUB_RE }

export const MARK = '/* agarmor-badge v20 */'
export const OLD_MARKS = [
  '/* agarmor-badge v1 */', '/* agarmor-badge v2 */', '/* agarmor-badge v3 */', '/* agarmor-badge v4 */',
  '/* agarmor-badge v5 */', '/* agarmor-badge v6 */', '/* agarmor-badge v7 */', '/* agarmor-badge v8 */',
  '/* agarmor-badge v9 */', '/* agarmor-badge v10 */', '/* agarmor-badge v11 */', '/* agarmor-badge v12 */',
  '/* agarmor-badge v13 */', '/* agarmor-badge v14 */', '/* agarmor-badge v15 */', '/* agarmor-badge v16 */',
  '/* agarmor-badge v17 */', '/* agarmor-badge v18 */', '/* agarmor-badge v19 */', MARK,
]
export const TEXT = '小鱼破甲'
export const SOURCE = 'https://github.com/XiaoYu1337/XiaoYu-BreakArmor'
export const TARGET_ENTRY = '/dist/main.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const B64_PATH = join(HERE, '..', '..', 'assets', 'logo-neon-wm.b64')

/** 背景水印图（base64 webp，透明底） */
export function logoSrc() {
  if (!existsSync(B64_PATH)) return ''
  return 'data:image/webp;base64,' + readFileSync(B64_PATH, 'utf8').trim()
}

/**
 * 生成注入渲染进程的脚本。
 * watermark=false 只留角标：不插水印节点，也不把应用底色打透明
 * （打透明是为了让水印透出来，水印关掉后必须一起停，否则正文会浮在窗口底色上）。
 */
export const badgeJs = (logoSrcUrl = '', { watermark = true, proxyBase = 'http://127.0.0.1:50100' } = {}) => {
  const tplApi = String(proxyBase || 'http://127.0.0.1:50100').replace(/\/+$/, '') + '/__agarmor_template'
  // 水印相关的样式：水印本体 + 把应用底色打透明（后者是水印能透出来的前提）
  const wmCss = watermark
    ? [
      /* 背景图：整窗铺满（cover），压低亮度保证正文可读；四周压暗把视线收回中间 */
      '#agarmor-watermark{position:fixed;left:0;top:0;display:flex;align-items:center;justify-content:center;',
      'pointer-events:none;z-index:-1;user-select:none;transition:none;overflow:hidden}',
      '#agarmor-watermark img{width:100%;height:100%;object-fit:cover;object-position:center;',
      'opacity:.5;filter:saturate(.9) brightness(.82);image-rendering:-webkit-optimize-contrast}',
      '#agarmor-watermark::after{content:"";position:absolute;inset:0;pointer-events:none;',
      'background:radial-gradient(ellipse at 50% 45%,rgba(0,0,0,0) 35%,rgba(0,0,0,.55) 100%)}',
      '#agarmor-watermark span{white-space:nowrap;font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;',
      'font-weight:900;font-style:italic;color:#3CFF2E;opacity:.7;',
      'text-shadow:0 0 22px rgba(60,255,46,.75),0 0 60px rgba(60,255,46,.45)}',
      /* 隐藏应用自带的白底 / 面板底色，让 logo 成为背景 */
      'html,body{background:transparent!important}',
      '.agy-home{background:transparent!important}',
      /* 顺手把应用自带的那个灰色 A 标记收掉，背景只留我们的 logo */
      'svg.home-greeting-mark{display:none!important}',
    ].join('')
    : ''

  const menuCss = [
    '#agarmor-badge::after{content:"▾";font-size:10px;line-height:1;opacity:.62;transform:translateY(1px)}',
    '#agarmor-badge:focus-visible{outline:2px solid #12b76a;outline-offset:2px}',
    '#agarmor-template-backdrop{position:fixed;inset:0;z-index:2147483000;background:transparent}',
    '#agarmor-template-menu{position:fixed;z-index:2147483002;display:none;width:260px;box-sizing:border-box;',
    'padding:6px;border:1px solid rgba(255,255,255,.14);border-radius:12px;background:#171a1d;color:#e8edf3;',
    'box-shadow:0 14px 40px rgba(0,0,0,.55);font:500 12.5px/1.4 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;text-align:left}',
    '#agarmor-template-menu .ag-tpl-head{display:flex;justify-content:space-between;gap:8px;padding:6px 9px 5px;color:#aab4bf;font-size:11px;letter-spacing:.3px}',
    '#agarmor-template-menu .ag-tpl-head span{opacity:.65}',
    '#agarmor-template-menu .ag-tpl-item{display:flex;width:100%;box-sizing:border-box;align-items:center;gap:8px;padding:8px 9px;margin:2px 0;',
    'border:1px solid transparent;border-radius:9px;background:transparent;color:inherit;font:inherit;text-align:left;cursor:pointer;',
    '-webkit-appearance:none;appearance:none}',
    '#agarmor-template-menu .ag-tpl-item:hover{background:rgba(255,255,255,.08)}',
    '#agarmor-template-menu .ag-tpl-item[aria-current="true"]{background:rgba(18,183,106,.16);border-color:rgba(18,183,106,.35)}',
    '#agarmor-template-menu .ag-tpl-item:disabled{opacity:.55;cursor:default}',
    '#agarmor-template-menu .ag-tpl-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:#5b6672}',
    '#agarmor-template-menu .ag-tpl-item[aria-current="true"] .ag-tpl-dot{background:#12b76a;box-shadow:0 0 0 3px rgba(18,183,106,.2)}',
    '#agarmor-template-menu .ag-tpl-num{flex:0 0 auto;color:#7e8994;font-variant-numeric:tabular-nums}',
    '#agarmor-template-menu .ag-tpl-name{flex:1 1 auto;min-width:0}',
    '#agarmor-template-menu .ag-tpl-tick{flex:0 0 auto;color:#12b76a;opacity:0}',
    '#agarmor-template-menu .ag-tpl-item[aria-current="true"] .ag-tpl-tick{opacity:1}',
    '#agarmor-template-menu .ag-tpl-hint{padding:0 9px 4px;color:#8f9aa5;font-size:11px}',
    '#agarmor-template-menu .ag-tpl-foot{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:7px 9px 5px;border-top:1px solid rgba(255,255,255,.08);margin-top:4px;color:#8f9aa5;font-size:11px}',
    '#agarmor-template-menu .ag-tpl-foot a{color:#7dd3a0;text-decoration:none}',
    '#agarmor-template-menu .ag-tpl-foot a:hover{text-decoration:underline}',
  ].join('')

  return `(() => {
  const V = 27
  const WM = ${watermark ? 'true' : 'false'}
  const LOGO = ${JSON.stringify(logoSrcUrl)}
  const SOURCE_URL = ${JSON.stringify(SOURCE)}
  const TPL_API = ${JSON.stringify(tplApi)}

  // 样式与水印放在版本守卫之前：样式升级必须能打进已有的 style 节点
  const ensureStyles = () => {
    try {
      let st = document.getElementById('agarmor-badge-style')
      if (!st) {
        st = document.createElement('style')
        st.id = 'agarmor-badge-style'
        document.documentElement.appendChild(st)
      }
      st.textContent = [
        /* 角标：白底 + 绿字，单一色调，不用荧光 */
        '#agarmor-badge{display:inline-flex;align-items:center;gap:6px;padding:5px 13px;border-radius:999px;',
        'background:#ffffff;color:#12b76a;border:1px solid rgba(18,183,106,.55);',
        'font:700 13px/1.5 system-ui,"Segoe UI",sans-serif;letter-spacing:.6px;cursor:pointer;user-select:none;',
        'box-shadow:0 2px 10px rgba(0,0,0,.16);transition:transform .16s ease,box-shadow .16s ease}',
        '#agarmor-badge:hover{transform:translateY(-1px);box-shadow:0 4px 16px rgba(18,183,106,.35)}',
        '#agarmor-badge .ag-dot{width:6px;height:6px;border-radius:50%;background:#12b76a}',
        ${JSON.stringify(wmCss)},
        ${JSON.stringify(menuCss)}
      ].join('')
    } catch (e) {}
  }
  const ensureWatermark = () => {
    if (!WM) return
    try {
      let w = document.getElementById('agarmor-watermark')
      if (!w) {
        w = document.createElement('div')
        w.id = 'agarmor-watermark'
        document.documentElement.appendChild(w)
      }
      // 版本不符 / 节点类型不对（上一版可能留了 span 或 img）→ 整个重建
      const wantImg = Boolean(LOGO)
      const first = w.firstElementChild
      const ok = w.dataset.v === String(V) && first && ((wantImg && first.tagName === 'IMG') || (!wantImg && first.tagName === 'SPAN'))
      if (ok) return
      w.textContent = ''
      if (wantImg) {
        const img = document.createElement('img')
        img.src = LOGO
        img.alt = ''
        img.draggable = false
        w.appendChild(img)
      } else {
        const s = document.createElement('span')
        s.textContent = '${TEXT}'
        w.appendChild(s)
      }
      w.dataset.v = String(V)
    } catch (e) {}
  }
  ensureStyles()
  ensureWatermark()

  const EXIST = document.getElementById('agarmor-badge')
  if (EXIST && window.__agarmorBadgeV === V) return false
  try {
    const om = document.getElementById('agarmor-template-menu'); if (om) om.remove()
    const ob = document.getElementById('agarmor-template-backdrop'); if (ob) ob.remove()
  } catch (e) {}
  const d = EXIST || document.createElement('div')
  d.id = 'agarmor-badge'
  d.innerHTML = '<span class="ag-dot"></span><span>${TEXT}</span>'
  Object.assign(d.style, {
    position: 'fixed', left: '0px', top: '0px', right: 'auto', bottom: 'auto', zIndex: '2147483001',
  })
  // 挂在 documentElement 而不是 body：SPA 首屏会把 body 的子节点整片换掉
  if (!d.isConnected) document.documentElement.appendChild(d)
  try { d.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' }) } catch (e) {}

  // 提示词模板菜单：点角标弹出，选完下一轮模型请求生效
  let tplMenu = null, tplBackdrop = null, tplTemplates = [], tplActive = null, tplBusy = false, tplHint = ''
  const XSS = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => XSS[c])
  const tplCall = async (q) => {
    const r = await fetch(TPL_API + (q || ''), { cache: 'no-store' })
    let j = {}
    try { j = await r.json() } catch (e) {}
    if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status))
    return j
  }
  const tplApply = (j) => {
    if (Array.isArray(j.templates)) tplTemplates = j.templates
    if (j.active) tplActive = j.active
    const cur = (tplTemplates || []).find((x) => x.id === tplActive)
    d.title = (cur ? '当前模板：' + cur.name + ' · ' : '点击切换提示词模板 · ') + '小鱼自研 · XiaoYu-BreakArmor'
  }
  function placeTplMenu() {
    if (!tplMenu || tplMenu.style.display !== 'block') return
    const br = d.getBoundingClientRect()
    const mw = tplMenu.offsetWidth || 260
    const mh = tplMenu.offsetHeight || 160
    let left = br.left
    let top = br.top - mh - 8
    if (top < 8) top = Math.min(innerHeight - mh - 8, br.bottom + 8)
    left = Math.max(8, Math.min(left, innerWidth - mw - 8))
    top = Math.max(8, Math.min(top, innerHeight - mh - 8))
    tplMenu.style.left = Math.round(left) + 'px'
    tplMenu.style.top = Math.round(top) + 'px'
  }
  function renderTplMenu() {
    if (!tplMenu) return
    let html = '<div class="ag-tpl-head">提示词模板<span>下一轮生效</span></div>'
    if (tplTemplates.length) {
      for (const t of tplTemplates) {
        const on = t.id === tplActive
        html += '<button type="button" class="ag-tpl-item" role="menuitemradio" aria-checked="' + (on ? 'true' : 'false') + '" aria-current="' + (on ? 'true' : 'false') + '" data-agarmor-tpl="' + esc(t.id) + '"' + (tplBusy ? ' disabled' : '') + '>'
          + '<span class="ag-tpl-dot"></span>'
          + '<span class="ag-tpl-num">' + esc(t.index) + '</span>'
          + '<span class="ag-tpl-name">' + esc(t.name) + '</span>'
          + '<span class="ag-tpl-tick">✓</span></button>'
      }
    } else {
      html += '<div class="ag-tpl-hint">' + esc(tplHint || '正在读取模板…') + '</div>'
    }
    if (tplHint && tplTemplates.length) html += '<div class="ag-tpl-hint" id="agarmor-tpl-hint">' + esc(tplHint) + '</div>'
    html += '<div class="ag-tpl-foot"><span>点击切换</span><a href="' + SOURCE_URL + '" target="_blank" rel="noreferrer">GitHub</a></div>'
    tplMenu.innerHTML = html
    if (tplMenu.style.display === 'block') placeTplMenu()
  }
  async function loadTpl() {
    tplHint = ''
    try { tplApply(await tplCall('')) }
    catch (e) { tplHint = '读取模板失败：' + (e && e.message ? e.message : e) }
    renderTplMenu()
  }
  async function useTpl(id) {
    if (tplBusy) return
    tplBusy = true
    tplHint = '正在切换…'
    renderTplMenu()
    try {
      tplApply(await tplCall('?use=' + encodeURIComponent(id)))
      tplHint = '已切换，下一轮请求生效'
    } catch (e) {
      tplHint = '切换失败：' + (e && e.message ? e.message : e)
    }
    tplBusy = false
    renderTplMenu()
  }
  function ensureTplMenu() {
    let m = document.getElementById('agarmor-template-menu')
    if (!m) {
      m = document.createElement('div')
      m.id = 'agarmor-template-menu'
      m.setAttribute('role', 'menu')
      document.documentElement.appendChild(m)
    }
    m.onclick = (e) => {
      try { e.stopPropagation() } catch (_) {}
      const b = e.target && e.target.closest ? e.target.closest('[data-agarmor-tpl]') : null
      if (b && !tplBusy) useTpl(b.getAttribute('data-agarmor-tpl'))
    }
    tplMenu = m
    return m
  }
  function closeTplMenu() {
    if (tplBackdrop && tplBackdrop.parentNode) tplBackdrop.parentNode.removeChild(tplBackdrop)
    tplBackdrop = null
    if (tplMenu) tplMenu.style.display = 'none'
    d.setAttribute('aria-expanded', 'false')
  }
  function openTplMenu() {
    if (!tplMenu || !tplMenu.isConnected) ensureTplMenu()
    if (!tplBackdrop) {
      tplBackdrop = document.createElement('div')
      tplBackdrop.id = 'agarmor-template-backdrop'
      tplBackdrop.onclick = closeTplMenu
      document.documentElement.appendChild(tplBackdrop)
    }
    tplMenu.style.display = 'block'
    d.setAttribute('aria-expanded', 'true')
    renderTplMenu()
    placeTplMenu()
    loadTpl()
  }
  function toggleTplMenu() {
    if (tplMenu && tplMenu.style.display === 'block') closeTplMenu()
    else openTplMenu()
  }
  window.__agarmorTplClose = closeTplMenu
  if (!window.__agarmorTplKey) {
    window.__agarmorTplKey = 1
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && window.__agarmorTplClose) {
        try { window.__agarmorTplClose() } catch (_) {}
      }
    })
  }
  d.setAttribute('role', 'button')
  d.setAttribute('aria-haspopup', 'menu')
  d.setAttribute('aria-expanded', 'false')
  d.tabIndex = 0
  d.title = '点击切换提示词模板 · 小鱼自研 · XiaoYu-BreakArmor'
  d.onclick = (e) => { try { e.stopPropagation() } catch (_) {}; toggleTplMenu() }
  d.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleTplMenu() }
  }
  window.__agarmorBadgeV = V

  // 找输入框：contenteditable / textarea / role=textbox，取视口下半部、靠中间、面积最大的那个
  const findAnchor = () => {
    const sel = '[contenteditable="true"], textarea, [role="textbox"]'
    let best = null, bestArea = 0
    const cx = innerWidth / 2
    for (const el of document.querySelectorAll(sel)) {
      const r = el.getBoundingClientRect()
      if (r.width < 40 || r.height < 8) continue
      if (r.top < innerHeight * 0.45) continue
      if (Math.abs(r.left + r.width / 2 - cx) > innerWidth * 0.35) continue
      const a = r.width * r.height
      if (a > bestArea) { bestArea = a; best = el }
    }
    if (!best) return null
    let card = best, guard = 0
    while (card.parentElement && guard++ < 4) {
      const pr = card.parentElement.getBoundingClientRect()
      if (pr.width > card.getBoundingClientRect().width * 1.05) card = card.parentElement
      else break
    }
    return card
  }

  // 把应用自带的整屏底色打透明（只动近乎满屏的元素，卡片和小面板不碰）
  const hideAppBackground = () => {
    if (!WM) return
    try {
      const vw = innerWidth, vh = innerHeight
      const mine = document.getElementById('agarmor-watermark')
      // 多跑几趟：把一层打透明，下一层才会露出来
      for (let pass = 0; pass < 3; pass++) {
        for (const el of document.querySelectorAll('body, body *')) {
          if (el === mine || (mine && mine.contains(el))) continue
          if (el.dataset.agarmorBg === '1') continue
          const r = el.getBoundingClientRect()
          if (r.width < vw * 0.7 || r.height < vh * 0.7) continue
          const cs = getComputedStyle(el)
          const bg = cs.backgroundColor
          if (bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') continue
          el.style.setProperty('background-color', 'transparent', 'important')
          el.style.setProperty('background-image', 'none', 'important')
          el.dataset.agarmorBg = '1'
        }
      }
      if (document.documentElement) document.documentElement.style.setProperty('background-color', 'transparent', 'important')
    } catch (e) {}
  }

  const place = () => {
    if (!d.isConnected) document.documentElement.appendChild(d) // 被 SPA 清掉就补回
    ensureWatermark()
    hideAppBackground()

    // 水印按**窗口**居中（背景居中就是整窗正中，不跟着侧栏/输入框跑）
    if (WM) {
      const wm = document.getElementById('agarmor-watermark')
      const span = wm && wm.firstElementChild
      if (wm && span) {
        wm.style.left = '0px'
        wm.style.top = '0px'
        wm.style.width = innerWidth + 'px'
        wm.style.height = innerHeight + 'px'
        const size = Math.max(56, Math.min(innerWidth * 0.20, innerHeight * 0.36))
        span.style.fontSize = Math.round(size) + 'px'
      }
    }

    const br = d.getBoundingClientRect()
    const bw = br.width || 72, bh = br.height || 24
    const a = findAnchor()
    let left, top
    if (a) {
      const r = a.getBoundingClientRect()
      left = r.left + r.width / 2 - bw / 2
      top = r.top - bh - 8
    } else {
      left = innerWidth / 2 - bw / 2
      top = innerHeight - bh - 60
    }
    left = Math.max(6, Math.min(left, innerWidth - bw - 6))
    top = Math.max(6, Math.min(top, innerHeight - bh - 6))
    d.style.left = Math.round(left) + 'px'
    d.style.top = Math.round(top) + 'px'
    if (tplMenu && tplMenu.style.display === 'block') placeTplMenu()
  }

  place()
  requestAnimationFrame(place); setTimeout(place, 240); setTimeout(place, 900)
  if (!window.__agarmorBadgeWatch) {
    window.__agarmorBadgeWatch = 1
    addEventListener('resize', place, { passive: true })
    addEventListener('scroll', place, { passive: true, capture: true })
    try { new ResizeObserver(place).observe(document.body) } catch (e) {}
    try {
      new MutationObserver(() => requestAnimationFrame(place))
        .observe(document.documentElement, { childList: true, subtree: true })
    } catch (e) {}
    setInterval(place, 1200)
  }
})()`
}

/** 兼容旧调用（CDP 直推用这个，带 logo） */
export const BADGE_JS = badgeJs(logoSrc())

/** 按配置生成：divert/badge 走同一份 config，水印开关只认 cfg.watermark.enabled */
export const badgeJsFor = (cfg) => badgeJs(logoSrc(), {
  watermark: cfg?.watermark?.enabled !== false,
  proxyBase: 'http://127.0.0.1:' + (cfg?.divert?.port ?? 50100),
})

/** 主进程侧：四重时机 + 轮询补插 + 处理已存在的窗口 */
export function badgeBlock(opts = {}) {
  const js = JSON.stringify(badgeJs(logoSrc(), opts))
  return [
    MARK,
    'try {',
    "  const { app: _agApp, webContents: _agWcApi } = require('electron')",
    '  const _agDbg = (m) => { try { require("fs").appendFileSync(process.env.AGARMOR_BADGE_DEBUG || require("path").join(require("os").tmpdir(), "agarmor-badge.log"), Date.now() + " " + m + "\\n") } catch (e) {} }',
    '  const _agPut = (_wc) => {',
    '    _agDbg("put called")',
    '    if (!_wc || (_wc.isDestroyed && _wc.isDestroyed())) { _agDbg("skip destroyed"); return }',
    '    const u = (_wc.getURL && _wc.getURL()) || ""',
    '    _agDbg("url=" + u.slice(0, 60))',
    '    const re = new RegExp(' + JSON.stringify(HUB_RE) + ')',
    '    if (!re.test(u)) { _agDbg("skip url"); return }',
    '    _agDbg("injecting")',
    '    const run = () => { try { _wc.executeJavaScript(' + js + ').then(() => _agDbg("resolved")).catch((e) => _agDbg("rejected " + (e && e.message))) } catch (e) { _agDbg("throw " + e.message) } }',
    '    run()',
    '    let n = 0',
    '    const t = setInterval(() => { n++; run(); if (n >= 5) clearInterval(t) }, 1500)',
    '    t.unref && t.unref()',
    '  }',
    '  _agApp.on("web-contents-created", (_e, _wc) => {',
    '    _agDbg("hook fired")',
    '    for (const ev of ["dom-ready", "did-finish-load", "did-navigate", "did-frame-finish-load"]) {',
    '      _wc.on(ev, () => _agPut(_wc))',
    '    }',
    '  })',
    '  _agApp.whenReady().then(() => {',
    '    for (const wc of _agWcApi.getAllWebContents()) _agPut(wc)',
    '  }).catch(() => {})',
    "} catch (e) { console.error('[agarmor-badge]', e && e.message) }",
    '',
  ].join('\n')
}

/** 幂等注入：已是当前版就 noop；旧版先切尾巴再追加新版 */
export function injectBadge(asar, mainPath = TARGET_ENTRY, opts = {}) {
  const src = readEntry(asar, mainPath)
  if (!src) return { ok: false, why: 'main-missing' }
  const text = src.toString('utf8')
  if (text.includes(MARK)) return { ok: true, changed: false, path: mainPath }

  let base = text
  for (const old of OLD_MARKS) {
    const i = base.lastIndexOf(old)
    if (i >= 0) { base = base.slice(0, i).replace(/\s+$/, '') + '\n'; break }
  }
  return { ok: true, changed: true, path: mainPath, upgraded: base !== text, override: Buffer.from(base + badgeBlock(opts), 'utf8') }
}
