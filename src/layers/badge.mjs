// 角标 + 悬浮控制台 + 背景水印：往 Electron 主进程塞一段「页面每次加载后注入 UI」的代码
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

export const MARK = '/* agarmor-badge v22 */'
export const OLD_MARKS = [
  '/* agarmor-badge v1 */', '/* agarmor-badge v2 */', '/* agarmor-badge v3 */', '/* agarmor-badge v4 */',
  '/* agarmor-badge v5 */', '/* agarmor-badge v6 */', '/* agarmor-badge v7 */', '/* agarmor-badge v8 */',
  '/* agarmor-badge v9 */', '/* agarmor-badge v10 */', '/* agarmor-badge v11 */', '/* agarmor-badge v12 */',
  '/* agarmor-badge v13 */', '/* agarmor-badge v14 */', '/* agarmor-badge v15 */', '/* agarmor-badge v16 */',
  '/* agarmor-badge v17 */', '/* agarmor-badge v18 */', '/* agarmor-badge v19 */', '/* agarmor-badge v20 */',
  '/* agarmor-badge v21 */',
  MARK,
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
  const baseUrl = String(proxyBase || 'http://127.0.0.1:50100').replace(/\/+$/, '')
  const tplApi = baseUrl + '/__agarmor_template'
  const widgetApi = baseUrl + '/__agarmor_widget'

  const wmBaseCss = [
    /* 背景图：整窗铺满（cover），压低亮度保证正文可读；四周压暗把视线收回中间 */
    '#agarmor-watermark{position:fixed;left:0;top:0;display:flex;align-items:center;justify-content:center;',
    'pointer-events:none;z-index:-1;user-select:none;transition:none;overflow:hidden}',
    '#agarmor-watermark img{width:100%;height:100%;object-fit:cover;object-position:center;',
    'opacity:.5;filter:saturate(.9) brightness(.82);image-rendering:-webkit-optimize-contrast}',
    '#agarmor-watermark::after{content:"";position:absolute;inset:0;pointer-events:none;',
    'background:radial-gradient(ellipse at 50% 45%,rgba(0,0,0,0) 35%,rgba(0,0,0,.55) 100%)}',
    '#agarmor-watermark span{white-space:nowrap;font-family:system-ui,"Segoe UI","Microsoft YaHei",sans-serif;',
    'font-weight:900;font-style:italic;color:#12b76a;opacity:.7;',
    'text-shadow:0 0 22px rgba(18,183,106,.55),0 0 56px rgba(18,183,106,.3)}',
    'html,body,.agy-home{background:transparent!important}',
    'svg.home-greeting-mark{display:none!important}',
  ].join('')

  const widgetCss = [
    /* 胶囊与收起圆点：暗色半透明磨砂，统一融入深色工作区 */
    '#agarmor-badge{display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 11px 0 9px;border-radius:999px;',
    'box-sizing:border-box;background:rgba(18,22,28,.76);color:#eef3f8;',
    'border:1px solid rgba(255,255,255,.15);',
    'backdrop-filter:blur(14px) saturate(1.4);-webkit-backdrop-filter:blur(14px) saturate(1.4);',
    'font:600 12px/1 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;letter-spacing:.3px;',
    'cursor:grab;user-select:none;touch-action:none;',
    'box-shadow:0 6px 20px rgba(0,0,0,.38),inset 0 1px 0 rgba(255,255,255,.08);',
    'transition:opacity .18s ease,transform .16s ease,border-color .16s ease,background-color .16s ease,box-shadow .16s ease}',
    '#agarmor-badge:hover{background:rgba(24,30,38,.86);border-color:rgba(255,255,255,.26);box-shadow:0 8px 24px rgba(0,0,0,.46)}',
    '#agarmor-badge[data-dragging="1"]{cursor:grabbing;transition:none!important;transform:scale(1.03)}',
    '#agarmor-badge:focus-visible{outline:2px solid #12b76a;outline-offset:2px}',
    '#agarmor-badge.ag-yield{opacity:.14!important;pointer-events:none!important}',
    '#agarmor-badge.ag-collapsed{width:30px;height:30px;padding:0;justify-content:center;border-radius:50%;gap:0}',
    '#agarmor-badge.ag-collapsed .ag-title,#agarmor-badge.ag-collapsed .ag-pill-meta,#agarmor-badge.ag-collapsed .ag-chev{display:none}',
    '#agarmor-badge .ag-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:#12b76a;box-shadow:0 0 0 3px rgba(18,183,106,.2)}',
    '#agarmor-badge.ag-collapsed .ag-dot{width:9px;height:9px}',
    '#agarmor-badge[data-ag-state="bypass"] .ag-dot{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.24)}',
    '#agarmor-badge[data-ag-state="warn"] .ag-dot{background:#eab308;box-shadow:0 0 0 3px rgba(234,179,8,.24)}',
    '#agarmor-badge[data-ag-state="offline"] .ag-dot{background:#ef4444;box-shadow:0 0 0 3px rgba(239,68,68,.24)}',
    '#agarmor-badge .ag-title{white-space:nowrap;color:#f3f6fa}',
    '#agarmor-badge .ag-pill-meta{padding:1px 6px;border-radius:999px;font-size:10.5px;font-weight:500;',
    'background:rgba(255,255,255,.08);color:#b7c2ce;white-space:nowrap;max-width:96px;overflow:hidden;text-overflow:ellipsis}',
    '#agarmor-badge[data-ag-state="bypass"] .ag-pill-meta{background:rgba(245,158,11,.18);color:#fcd34d}',
    '#agarmor-badge[data-ag-state="offline"] .ag-pill-meta{background:rgba(239,68,68,.18);color:#fca5a5}',
    '#agarmor-badge .ag-chev{font-size:9px;line-height:1;opacity:.65;margin-left:1px}',
    /* 展开面板：沿用 #agarmor-template-menu 以兼容 UI 探针与遮罩关闭契约 */
    '#agarmor-template-backdrop{position:fixed;inset:0;z-index:2147483000;background:transparent}',
    '#agarmor-template-menu{position:fixed;z-index:2147483002;display:none;width:320px;max-height:calc(100vh - 20px);overflow-y:auto;',
    'box-sizing:border-box;padding:10px;border:1px solid rgba(255,255,255,.15);border-radius:14px;',
    'background:rgba(16,20,26,.86);color:#e8edf3;',
    'backdrop-filter:blur(20px) saturate(1.45);-webkit-backdrop-filter:blur(20px) saturate(1.45);',
    'box-shadow:0 18px 48px rgba(0,0,0,.58),inset 0 1px 0 rgba(255,255,255,.07);',
    'font:500 12px/1.42 system-ui,"Segoe UI","Microsoft YaHei",sans-serif;text-align:left}',
    '#agarmor-template-menu .ag-panel-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 2px 8px;border-bottom:1px solid rgba(255,255,255,.08)}',
    '#agarmor-template-menu .ag-panel-brand{display:flex;align-items:center;gap:7px;min-width:0}',
    '#agarmor-template-menu .ag-panel-brand strong{font-size:13px;font-weight:700;color:#f7fafc}',
    '#agarmor-template-menu .ag-live-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:999px;font-size:10.5px;background:rgba(18,183,106,.16);color:#6ee7b7}',
    '#agarmor-template-menu .ag-live-pill.bypass{background:rgba(245,158,11,.18);color:#fcd34d}',
    '#agarmor-template-menu .ag-live-pill.offline{background:rgba(239,68,68,.18);color:#fca5a5}',
    '#agarmor-template-menu .ag-head-btns{display:flex;align-items:center;gap:4px}',
    '#agarmor-template-menu .ag-mini-btn{padding:3px 7px;border-radius:7px;border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.06);color:#cbd5e1;font:inherit;font-size:10.5px;cursor:pointer}',
    '#agarmor-template-menu .ag-mini-btn:hover{background:rgba(255,255,255,.13);color:#fff}',
    '#agarmor-template-menu .ag-sec{margin-top:8px}',
    '#agarmor-template-menu .ag-sec-title{display:flex;justify-content:space-between;align-items:center;color:#94a3b8;font-size:10.5px;margin-bottom:5px;padding:0 2px}',
    '#agarmor-template-menu .ag-prof-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}',
    '#agarmor-template-menu .ag-prof-card{padding:6px 8px;border-radius:9px;background:rgba(255,255,255,.045);border:1px solid rgba(255,255,255,.07);min-width:0}',
    '#agarmor-template-menu .ag-prof-top{display:flex;align-items:center;justify-content:space-between;gap:4px}',
    '#agarmor-template-menu .ag-prof-name{font-weight:600;color:#e2e8f0;font-size:11.5px;white-space:nowrap}',
    '#agarmor-template-menu .ag-prof-state{font-size:10px;padding:1px 5px;border-radius:999px;background:rgba(18,183,106,.16);color:#6ee7b7}',
    '#agarmor-template-menu .ag-prof-state.off{background:rgba(148,163,184,.14);color:#94a3b8}',
    '#agarmor-template-menu .ag-prof-cand{margin-top:2px;font-size:10.5px;color:#94a3b8;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#agarmor-template-menu .ag-turns{display:flex;flex-direction:column;gap:4px}',
    '#agarmor-template-menu .ag-turn-row{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:5px 8px;border-radius:8px;background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.06);font-size:11px}',
    '#agarmor-template-menu .ag-turn-l{display:flex;align-items:center;gap:6px;min-width:0;flex:1}',
    '#agarmor-template-menu .ag-turn-m{color:#e2e8f0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '#agarmor-template-menu .ag-turn-r{color:#94a3b8;font-variant-numeric:tabular-nums;white-space:nowrap;font-size:10.5px}',
    '#agarmor-template-menu .ag-vtag{flex:0 0 auto;padding:1px 5px;border-radius:5px;font-size:10px;font-weight:700;text-transform:uppercase}',
    '#agarmor-template-menu .ag-vtag.pass{background:rgba(18,183,106,.2);color:#6ee7b7}',
    '#agarmor-template-menu .ag-vtag.refusal,#agarmor-template-menu .ag-vtag.fallback{background:rgba(234,179,8,.2);color:#fde047}',
    '#agarmor-template-menu .ag-vtag.blocked,#agarmor-template-menu .ag-vtag.empty,#agarmor-template-menu .ag-vtag.truncated{background:rgba(239,68,68,.2);color:#fca5a5}',
    '#agarmor-template-menu .ag-tpl-item{display:flex;width:100%;box-sizing:border-box;align-items:center;gap:8px;padding:6px 8px;margin:2px 0;',
    'border:1px solid transparent;border-radius:9px;background:rgba(255,255,255,.035);color:inherit;font:inherit;text-align:left;cursor:pointer;',
    '-webkit-appearance:none;appearance:none}',
    '#agarmor-template-menu .ag-tpl-item:hover{background:rgba(255,255,255,.09)}',
    '#agarmor-template-menu .ag-tpl-item[aria-current="true"]{background:rgba(18,183,106,.16);border-color:rgba(18,183,106,.38)}',
    '#agarmor-template-menu .ag-tpl-item:disabled{opacity:.55;cursor:default}',
    '#agarmor-template-menu .ag-tpl-dot{flex:0 0 auto;width:7px;height:7px;border-radius:50%;background:#64748b}',
    '#agarmor-template-menu .ag-tpl-item[aria-current="true"] .ag-tpl-dot{background:#12b76a;box-shadow:0 0 0 3px rgba(18,183,106,.22)}',
    '#agarmor-template-menu .ag-tpl-num{flex:0 0 auto;color:#94a3b8;font-variant-numeric:tabular-nums}',
    '#agarmor-template-menu .ag-tpl-name{flex:1 1 auto;min-width:0}',
    '#agarmor-template-menu .ag-tpl-tick{flex:0 0 auto;color:#12b76a;opacity:0}',
    '#agarmor-template-menu .ag-tpl-item[aria-current="true"] .ag-tpl-tick{opacity:1}',
    '#agarmor-template-menu .ag-ctl-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:5px}',
    '#agarmor-template-menu .ag-ctl-btn{display:flex;align-items:center;justify-content:space-between;gap:5px;padding:7px 8px;border-radius:9px;',
    'border:1px solid rgba(255,255,255,.1);background:rgba(255,255,255,.05);color:#e2e8f0;font:inherit;font-size:11px;cursor:pointer;text-align:left}',
    '#agarmor-template-menu .ag-ctl-btn:hover{background:rgba(255,255,255,.11)}',
    '#agarmor-template-menu .ag-ctl-btn.on{background:rgba(18,183,106,.16);border-color:rgba(18,183,106,.4);color:#a7f3d0}',
    '#agarmor-template-menu .ag-ctl-btn.warn{background:rgba(245,158,11,.18);border-color:rgba(245,158,11,.45);color:#fde68a}',
    '#agarmor-template-menu .ag-ctl-btn:disabled{opacity:.5;cursor:default}',
    '#agarmor-template-menu .ag-tpl-hint{padding:4px 3px 0;color:#94a3b8;font-size:11px}',
    '#agarmor-template-menu .ag-tpl-foot{display:flex;justify-content:space-between;gap:8px;align-items:center;padding:8px 2px 2px;border-top:1px solid rgba(255,255,255,.08);margin-top:8px;color:#94a3b8;font-size:10.5px}',
    '#agarmor-template-menu .ag-tpl-foot a{color:#6ee7b7;text-decoration:none}',
    '#agarmor-template-menu .ag-tpl-foot a:hover{text-decoration:underline}',
  ].join('')

  return `(() => {
  const V = 29
  const WM_DEFAULT = ${watermark ? 'true' : 'false'}
  const LOGO = ${JSON.stringify(logoSrcUrl)}
  const SOURCE_URL = ${JSON.stringify(SOURCE)}
  const TPL_API = ${JSON.stringify(tplApi)}
  const WIDGET_API = ${JSON.stringify(widgetApi)}
  const STORE_KEY = 'agarmor:widget:v1'
  const WM_CSS = ${JSON.stringify(wmBaseCss)}
  const WIDGET_CSS = ${JSON.stringify(widgetCss)}

  const readPrefs = () => {
    try {
      const raw = localStorage.getItem(STORE_KEY)
      const p = raw ? JSON.parse(raw) : {}
      return p && typeof p === 'object' ? p : {}
    } catch (e) { return {} }
  }
  let prefs = readPrefs()
  const savePrefs = (patch) => {
    prefs = Object.assign({}, prefs, patch || {})
    try { localStorage.setItem(STORE_KEY, JSON.stringify(prefs)) } catch (e) {}
  }
  const wmActive = () => (typeof prefs.wmEnabled === 'boolean' ? prefs.wmEnabled : WM_DEFAULT)

  const restoreAppBackground = () => {
    try {
      const w = document.getElementById('agarmor-watermark')
      if (w && w.parentNode) w.parentNode.removeChild(w)
      if (document.documentElement && document.documentElement.dataset.agarmorBg === '1') {
        document.documentElement.style.removeProperty('background-color')
        delete document.documentElement.dataset.agarmorBg
      }
      for (const el of document.querySelectorAll('[data-agarmor-bg="1"]')) {
        el.style.removeProperty('background-color')
        el.style.removeProperty('background-image')
        delete el.dataset.agarmorBg
      }
    } catch (e) {}
  }

  const ensureStyles = () => {
    try {
      let st = document.getElementById('agarmor-badge-style')
      if (!st) {
        st = document.createElement('style')
        st.id = 'agarmor-badge-style'
        document.documentElement.appendChild(st)
      }
      st.textContent = (wmActive() ? WM_CSS : '') + WIDGET_CSS
    } catch (e) {}
  }

  const ensureWatermark = () => {
    if (!wmActive()) {
      restoreAppBackground()
      return
    }
    try {
      let w = document.getElementById('agarmor-watermark')
      if (!w) {
        w = document.createElement('div')
        w.id = 'agarmor-watermark'
        document.documentElement.appendChild(w)
      }
      const wantImg = Boolean(LOGO)
      const first = w.firstElementChild
      const ok = w.dataset.v === String(V) && first && ((wantImg && first.tagName === 'IMG') || (!wantImg && first.tagName === 'SPAN'))
      if (!ok) {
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
      }
      w.style.left = '0px'
      w.style.top = '0px'
      w.style.width = innerWidth + 'px'
      w.style.height = innerHeight + 'px'
      if (!wantImg && w.firstElementChild) {
        const size = Math.max(56, Math.min(innerWidth * 0.20, innerHeight * 0.36))
        w.firstElementChild.style.fontSize = Math.round(size) + 'px'
      }
    } catch (e) {}
  }

  // 低频受限底色透明化：只在初始化、窗口尺寸变化、路由切换或切换水印时触发，不在流式输出期跑全树扫描
  const hideAppBackground = () => {
    if (!wmActive()) return
    try {
      const vw = innerWidth, vh = innerHeight
      const mine = document.getElementById('agarmor-watermark')
      const badgeEl = document.getElementById('agarmor-badge')
      const menuEl = document.getElementById('agarmor-template-menu')
      if (document.documentElement) {
        document.documentElement.style.setProperty('background-color', 'transparent', 'important')
        document.documentElement.dataset.agarmorBg = '1'
      }
      const roots = document.body ? [document.body, ...document.body.querySelectorAll('div, main, section, aside')] : []
      for (const el of roots) {
        if (el === mine || el === badgeEl || el === menuEl) continue
        if ((mine && mine.contains(el)) || (menuEl && menuEl.contains(el))) continue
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
  d.innerHTML = '<span class="ag-dot"></span><span class="ag-title">${TEXT}</span><span class="ag-pill-meta"></span><span class="ag-chev">▾</span>'
  Object.assign(d.style, {
    position: 'fixed', left: '0px', top: '0px', right: 'auto', bottom: 'auto', zIndex: '2147483001',
  })
  if (!d.isConnected) document.documentElement.appendChild(d)
  try { d.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' }) } catch (e) {}

  const titleNode = () => d.querySelector('.ag-title')
  const metaNode = () => d.querySelector('.ag-pill-meta')

  let tplMenu = null, tplBackdrop = null, pollTimer = null
  let widgetState = {
    alive: false,
    legacyOnly: false,
    mode: 'inject',
    runtimeBypass: false,
    port: null,
    active: null,
    templates: [],
    profiles: [],
    memo: { content: 0, session: 0, total: 0 },
    recentTurns: [],
  }
  let uiBusy = false, uiHint = '', isDragging = false

  const XSS = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => XSS[c])

  const callJson = async (url) => {
    const r = await fetch(url, { cache: 'no-store' })
    let j = {}
    try { j = await r.json() } catch (e) {}
    if (!r.ok || !j || !j.ok) throw new Error((j && j.error) || ('HTTP ' + r.status))
    return j
  }

  const syncCapsule = () => {
    d.classList.toggle('ag-collapsed', Boolean(prefs.collapsed))
    const last = widgetState.recentTurns && widgetState.recentTurns[0]
    let st = 'ok'
    let meta = 'T' + ((widgetState.templates.find((t) => t.id === widgetState.active)?.index) || '1')
    if (!widgetState.alive && !widgetState.legacyOnly) {
      st = 'offline'
      meta = '离线'
    } else if (widgetState.runtimeBypass) {
      st = 'bypass'
      meta = '直连'
    } else if (last && last.verdict && last.verdict !== 'pass') {
      st = 'warn'
      meta = String(last.verdict).toUpperCase().slice(0, 7)
    } else if (last && last.verdict === 'pass') {
      meta = 'A' + (last.finalArm >= 0 ? last.finalArm : '0') + ' · OK'
    }
    d.setAttribute('data-ag-state', st)
    const mn = metaNode()
    if (mn) mn.textContent = meta
    const tn = titleNode()
    if (tn && tn.textContent !== '${TEXT}') tn.textContent = '${TEXT}'
    const curTpl = (widgetState.templates || []).find((x) => x.id === widgetState.active)
    const parts = [curTpl ? '模板: ' + curTpl.name : null, widgetState.runtimeBypass ? '临时直连对比中' : null, last ? '最近: ' + last.verdict : null, '小鱼自研 · XiaoYu-BreakArmor'].filter(Boolean)
    d.title = parts.join(' · ')
  }

  const applyPayload = (j, { legacyOnly = false } = {}) => {
    widgetState = {
      alive: true,
      legacyOnly,
      mode: j.mode || 'inject',
      runtimeBypass: Boolean(j.runtimeBypass),
      port: j.port || null,
      active: j.active || widgetState.active,
      templates: Array.isArray(j.templates) ? j.templates : widgetState.templates,
      profiles: Array.isArray(j.profiles) ? j.profiles : [],
      memo: j.memo || { content: 0, session: 0, total: 0 },
      recentTurns: Array.isArray(j.recentTurns) ? j.recentTurns : [],
    }
    if (j.actionNote) uiHint = String(j.actionNote)
    syncCapsule()
  }

  const shortCand = (c) => {
    if (!c) return '默认/直通'
    return String(c).replace(/^(?:helium|neon|carbon)-/, '')
  }
  const shortModel = (m) => {
    const s = String(m || 'unknown').replace(/^gemini-(?:4-)?/i, '')
    return s.length > 18 ? s.slice(0, 18) : s
  }
  const fmtDur = (ms) => {
    const n = Number(ms) || 0
    return n >= 1000 ? (n / 1000).toFixed(1) + 's' : n + 'ms'
  }

  function placeTplMenu() {
    if (!tplMenu || tplMenu.style.display !== 'block') return
    const br = d.getBoundingClientRect()
    const mw = tplMenu.offsetWidth || 320
    const mh = tplMenu.offsetHeight || 280
    let left = br.right - mw
    if (left < 8) left = br.left
    let top = br.top - mh - 10
    if (top < 8) top = Math.min(innerHeight - mh - 8, br.bottom + 10)
    left = Math.max(8, Math.min(left, innerWidth - mw - 8))
    top = Math.max(8, Math.min(top, innerHeight - mh - 8))
    tplMenu.style.left = Math.round(left) + 'px'
    tplMenu.style.top = Math.round(top) + 'px'
  }

  function renderTplMenu() {
    if (!tplMenu) return
    const pillCls = !widgetState.alive ? 'offline' : (widgetState.runtimeBypass ? 'bypass' : '')
    const pillTxt = !widgetState.alive
      ? '代理离线'
      : widgetState.legacyOnly
        ? '旧版兼容'
        : (widgetState.runtimeBypass ? '直连对比' : ('在线 :' + (widgetState.port || 50100)))

    let html = '<div class="ag-panel-head">'
      + '<div class="ag-panel-brand"><strong>${TEXT}</strong><span class="ag-live-pill ' + pillCls + '">' + esc(pillTxt) + '</span></div>'
      + '<div class="ag-head-btns">'
      + '<button type="button" class="ag-mini-btn" data-agarmor-act="collapse">' + (prefs.collapsed ? '展开胶囊' : '收起圆点') + '</button>'
      + '<button type="button" class="ag-mini-btn" data-agarmor-act="reset_pos">复位</button>'
      + '</div></div>'

    if (widgetState.profiles.length) {
      html += '<div class="ag-sec"><div class="ag-sec-title"><span>模型跑道与候选</span><span>' + esc(widgetState.mode) + '</span></div><div class="ag-prof-grid">'
      for (const p of widgetState.profiles) {
        if (p.id === 'claude' && !p.configuredArmor) continue
        const on = Boolean(p.armorEnabled)
        const tag = on ? (p.maxAttempts ? p.maxAttempts + '臂' : '破甲') : (widgetState.runtimeBypass && p.configuredArmor ? '直连' : '透传')
        html += '<div class="ag-prof-card">'
          + '<div class="ag-prof-top"><span class="ag-prof-name">' + esc(p.id) + '</span><span class="ag-prof-state ' + (on ? '' : 'off') + '">' + esc(tag) + '</span></div>'
          + '<div class="ag-prof-cand" title="' + esc(p.candidate || '') + '">' + esc(p.legacy ? 'legacy · 模板跟随' : shortCand(p.candidate)) + '</div>'
          + '</div>'
      }
      html += '</div></div>'
    }

    html += '<div class="ag-sec"><div class="ag-sec-title"><span>最近请求遥测</span><span>拒答缓存 ' + esc(widgetState.memo?.total || 0) + ' 条</span></div>'
    if (widgetState.recentTurns.length) {
      html += '<div class="ag-turns">'
      for (const t of widgetState.recentTurns.slice(0, 4)) {
        const v = String(t.verdict || 'empty')
        const trace = Array.isArray(t.armTrace) && t.armTrace.length > 1
          ? t.armTrace.join('→')
          : (t.finalArm >= 0 ? ('A' + t.finalArm + (t.attempts > 1 ? '/' + t.attempts + '试' : '')) : '直通')
        const extra = t.thinkHit ? ' · 思考抢断' : (t.memoHit ? ' · 命中缓存' : '')
        const tip = [t.candidate ? '候选: ' + t.candidate : null, t.thinkHit ? '抢断命中: ' + t.thinkHit : null].filter(Boolean).join(' | ')
        html += '<div class="ag-turn-row" title="' + esc(tip) + '">'
          + '<div class="ag-turn-l"><span class="ag-vtag ' + esc(v) + '">' + esc(v) + '</span><span class="ag-turn-m">' + esc(shortModel(t.model)) + esc(extra) + '</span></div>'
          + '<div class="ag-turn-r">' + esc(trace) + ' · ' + esc(fmtDur(t.latencyMs)) + '</div>'
          + '</div>'
      }
      html += '</div>'
    } else {
      html += '<div class="ag-tpl-hint">' + esc(widgetState.legacyOnly ? '需重启本地代理以启用实时遥测' : '尚无本代理周期内的主对话记录') + '</div>'
    }
    html += '</div>'

    html += '<div class="ag-sec"><div class="ag-sec-title"><span>提示词模板</span><span>下一轮生效</span></div>'
    if (widgetState.templates.length) {
      for (const t of widgetState.templates) {
        const on = t.id === widgetState.active
        html += '<button type="button" class="ag-tpl-item" role="menuitemradio" aria-checked="' + (on ? 'true' : 'false') + '" aria-current="' + (on ? 'true' : 'false') + '" data-agarmor-tpl="' + esc(t.id) + '"' + (uiBusy ? ' disabled' : '') + '>'
          + '<span class="ag-tpl-dot"></span>'
          + '<span class="ag-tpl-num">' + esc(t.index) + '</span>'
          + '<span class="ag-tpl-name">' + esc(t.name) + '</span>'
          + '<span class="ag-tpl-tick">✓</span></button>'
      }
    } else {
      html += '<div class="ag-tpl-hint">正在读取模板…</div>'
    }
    html += '</div>'

    const wmOn = wmActive()
    const bpOn = Boolean(widgetState.runtimeBypass)
    html += '<div class="ag-sec"><div class="ag-sec-title"><span>快捷控制</span><span>可拖拽胶囊</span></div>'
      + '<div class="ag-ctl-grid">'
      + '<button type="button" class="ag-ctl-btn ' + (bpOn ? 'warn' : '') + '" data-agarmor-act="bypass"' + ((uiBusy || widgetState.legacyOnly) ? ' disabled' : '') + '><span>临时直连对比</span><span>' + (bpOn ? '开' : '关') + '</span></button>'
      + '<button type="button" class="ag-ctl-btn ' + (wmOn ? 'on' : '') + '" data-agarmor-act="watermark"><span>背景水印显示</span><span>' + (wmOn ? '开' : '关') + '</span></button>'
      + '<button type="button" class="ag-ctl-btn" data-agarmor-act="clear_memo"' + ((uiBusy || widgetState.legacyOnly) ? ' disabled' : '') + '><span>清空拒答缓存</span><span>' + esc(widgetState.memo?.total || 0) + '</span></button>'
      + '<button type="button" class="ag-ctl-btn" data-agarmor-act="refresh"' + (uiBusy ? ' disabled' : '') + '><span>刷新状态</span><span>↻</span></button>'
      + '</div></div>'

    if (uiHint) html += '<div class="ag-tpl-hint" id="agarmor-tpl-hint">' + esc(uiHint) + '</div>'
    html += '<div class="ag-tpl-foot"><span>小鱼自研 · XiaoYu-BreakArmor</span><a href="' + SOURCE_URL + '" target="_blank" rel="noreferrer">GitHub</a></div>'

    tplMenu.innerHTML = html
    if (tplMenu.style.display === 'block') placeTplMenu()
  }

  async function loadWidget(silent = false) {
    if (!silent) uiHint = ''
    try {
      applyPayload(await callJson(WIDGET_API), { legacyOnly: false })
    } catch (e) {
      try {
        applyPayload(await callJson(TPL_API), { legacyOnly: true })
        if (!silent) uiHint = '代理控制口未升级，仅显示模板切换'
      } catch (e2) {
        widgetState.alive = false
        widgetState.legacyOnly = false
        syncCapsule()
        uiHint = '读取状态失败：' + (e2 && e2.message ? e2.message : e2)
      }
    }
    renderTplMenu()
  }

  async function callAction(query, fallbackTplId = null) {
    if (uiBusy) return
    uiBusy = true
    renderTplMenu()
    try {
      applyPayload(await callJson(WIDGET_API + query), { legacyOnly: false })
    } catch (e) {
      if (fallbackTplId) {
        try {
          applyPayload(await callJson(TPL_API + '?use=' + encodeURIComponent(fallbackTplId)), { legacyOnly: true })
          uiHint = '已切换，下一轮请求生效'
        } catch (e2) {
          uiHint = '操作失败：' + (e2 && e2.message ? e2.message : e2)
        }
      } else {
        uiHint = '操作失败：' + (e && e.message ? e.message : e)
      }
    }
    uiBusy = false
    renderTplMenu()
  }

  function handleMenuAction(act) {
    if (act === 'collapse') {
      savePrefs({ collapsed: !prefs.collapsed })
      syncCapsule()
      place()
      renderTplMenu()
      return
    }
    if (act === 'reset_pos') {
      savePrefs({ mode: 'anchor', dock: null, xPct: null, yPct: null })
      uiHint = '已恢复默认贴靠位置'
      place()
      renderTplMenu()
      return
    }
    if (act === 'watermark') {
      const next = !wmActive()
      savePrefs({ wmEnabled: next })
      ensureStyles()
      ensureWatermark()
      if (next) hideAppBackground()
      uiHint = next ? '已开启背景水印' : '已隐藏背景水印'
      renderTplMenu()
      return
    }
    if (act === 'bypass') { callAction('?action=bypass&value=toggle'); return }
    if (act === 'clear_memo') { callAction('?action=clear_memo'); return }
    if (act === 'refresh') { loadWidget(false) }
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
      const tplBtn = e.target && e.target.closest ? e.target.closest('[data-agarmor-tpl]') : null
      if (tplBtn && !uiBusy) {
        const id = tplBtn.getAttribute('data-agarmor-tpl')
        uiHint = '正在切换…'
        callAction('?action=template&use=' + encodeURIComponent(id), id)
        return
      }
      const actBtn = e.target && e.target.closest ? e.target.closest('[data-agarmor-act]') : null
      if (actBtn) handleMenuAction(actBtn.getAttribute('data-agarmor-act'))
    }
    tplMenu = m
    return m
  }

  function stopPoll() {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  }

  function closeTplMenu() {
    stopPoll()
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
    loadWidget(false)
    stopPoll()
    pollTimer = setInterval(() => {
      if (tplMenu && tplMenu.style.display === 'block') loadWidget(true)
      else stopPoll()
    }, 2500)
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

  // 指针拖拽（支持鼠标/触屏）+ 贴边吸附 + 持久化
  let dragMoved = false, suppressClick = false
  let dragStartX = 0, dragStartY = 0, dragBaseLeft = 0, dragBaseTop = 0, activePtr = null

  const onDragMove = (e) => {
    if (activePtr !== null && e.pointerId !== activePtr) return
    const dx = e.clientX - dragStartX
    const dy = e.clientY - dragStartY
    if (!dragMoved && (dx * dx + dy * dy) < 16) return
    if (!dragMoved) {
      dragMoved = true
      isDragging = true
      d.setAttribute('data-dragging', '1')
    }
    const br = d.getBoundingClientRect()
    const bw = br.width || 96, bh = br.height || 28
    const left = Math.max(6, Math.min(dragBaseLeft + dx, innerWidth - bw - 6))
    const top = Math.max(6, Math.min(dragBaseTop + dy, innerHeight - bh - 6))
    d.style.left = Math.round(left) + 'px'
    d.style.top = Math.round(top) + 'px'
    if (tplMenu && tplMenu.style.display === 'block') placeTplMenu()
  }

  const endDrag = (e) => {
    if (activePtr !== null && e && e.pointerId !== undefined && e.pointerId !== activePtr) return
    removeEventListener('pointermove', onDragMove)
    removeEventListener('pointerup', endDrag)
    removeEventListener('pointercancel', endDrag)
    activePtr = null
    if (!dragMoved) return
    isDragging = false
    d.removeAttribute('data-dragging')
    suppressClick = true
    setTimeout(() => { suppressClick = false }, 80)

    const br = d.getBoundingClientRect()
    const bw = br.width || 96, bh = br.height || 28
    let left = br.left
    const top = Math.max(6, Math.min(br.top, innerHeight - bh - 6))
    let dock = null
    if (left <= 18) { left = 6; dock = 'left' }
    else if (left + bw >= innerWidth - 18) { left = Math.max(6, innerWidth - bw - 6); dock = 'right' }
    const maxX = Math.max(1, innerWidth - bw)
    const maxY = Math.max(1, innerHeight - bh)
    savePrefs({
      mode: 'custom',
      dock,
      xPct: Number((left / maxX).toFixed(4)),
      yPct: Number((top / maxY).toFixed(4)),
    })
    d.style.left = Math.round(left) + 'px'
    d.style.top = Math.round(top) + 'px'
    if (tplMenu && tplMenu.style.display === 'block') placeTplMenu()
  }

  d.onpointerdown = (e) => {
    if (e.button !== 0) return
    dragMoved = false
    activePtr = e.pointerId
    dragStartX = e.clientX
    dragStartY = e.clientY
    const r = d.getBoundingClientRect()
    dragBaseLeft = r.left
    dragBaseTop = r.top
    addEventListener('pointermove', onDragMove)
    addEventListener('pointerup', endDrag)
    addEventListener('pointercancel', endDrag)
  }

  d.setAttribute('role', 'button')
  d.setAttribute('aria-haspopup', 'menu')
  d.setAttribute('aria-expanded', 'false')
  d.tabIndex = 0
  d.onclick = (e) => {
    try { e.stopPropagation() } catch (_) {}
    if (suppressClick) { suppressClick = false; return }
    toggleTplMenu()
  }
  d.onkeydown = (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleTplMenu() }
  }
  window.__agarmorBadgeV = V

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

  // 检测是否与宿主下拉浮层（如模型选择器“极高”项）矩形碰撞，有碰撞即临时淡出避让并透传点击
  const checkOverlayYield = () => {
    if (isDragging || (tplMenu && tplMenu.style.display === 'block')) {
      d.classList.remove('ag-yield')
      return
    }
    const br = d.getBoundingClientRect()
    let hit = false
    const overlays = document.querySelectorAll('.agy-overlay-item, [role="listbox"], [role="menu"]:not(#agarmor-template-menu)')
    for (const el of overlays) {
      if (el === d || el.contains(d)) continue
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) continue
      if (br.left < r.right + 4 && br.right > r.left - 4 && br.top < r.bottom + 4 && br.bottom > r.top - 4) {
        hit = true
        break
      }
    }
    d.classList.toggle('ag-yield', hit)
  }

  let lastUrl = location.href
  const place = (forceBg = false) => {
    if (isDragging) return
    if (!d.isConnected) document.documentElement.appendChild(d)
    if (forceBg || location.href !== lastUrl) {
      lastUrl = location.href
      ensureWatermark()
      if (wmActive()) hideAppBackground()
    } else if (wmActive()) {
      ensureWatermark()
    }

    syncCapsule()
    const br = d.getBoundingClientRect()
    const bw = br.width || (prefs.collapsed ? 30 : 108)
    const bh = br.height || 28
    let left, top

    if (prefs.mode === 'custom' && typeof prefs.xPct === 'number' && typeof prefs.yPct === 'number') {
      const maxX = Math.max(1, innerWidth - bw)
      const maxY = Math.max(1, innerHeight - bh)
      left = prefs.dock === 'left' ? 6 : (prefs.dock === 'right' ? Math.max(6, innerWidth - bw - 6) : prefs.xPct * maxX)
      top = prefs.yPct * maxY
    } else {
      // 默认停靠在输入框右上外沿，远离左下角模型开关与中央弹层
      const a = findAnchor()
      if (a) {
        const r = a.getBoundingClientRect()
        left = r.right - bw - 4
        top = r.top - bh - 10
      } else {
        left = innerWidth - bw - 16
        top = innerHeight - bh - 60
      }
    }
    left = Math.max(6, Math.min(left, innerWidth - bw - 6))
    top = Math.max(6, Math.min(top, innerHeight - bh - 6))
    d.style.left = Math.round(left) + 'px'
    d.style.top = Math.round(top) + 'px'
    checkOverlayYield()
    if (tplMenu && tplMenu.style.display === 'block') placeTplMenu()
  }

  let placeRaf = 0
  const schedulePlace = (forceBg = false) => {
    if (placeRaf) return
    placeRaf = requestAnimationFrame(() => {
      placeRaf = 0
      place(forceBg)
    })
  }

  place(true)
  setTimeout(() => schedulePlace(true), 320)
  setTimeout(() => schedulePlace(false), 1100)
  // 首次轻量拉取一次代理状态，用于点亮呼吸灯与紧凑副标
  loadWidget(true).catch(() => {})

  if (!window.__agarmorBadgeWatch) {
    window.__agarmorBadgeWatch = 1
    addEventListener('resize', () => schedulePlace(true), { passive: true })
    // 只监听 documentElement 直接子级变化，防止流式吐字触发全树重排
    try {
      new MutationObserver(() => {
        if (!d.isConnected) schedulePlace(true)
      }).observe(document.documentElement, { childList: true, subtree: false })
    } catch (e) {}
    setInterval(() => {
      if (!d.isConnected || location.href !== lastUrl) schedulePlace(true)
      else checkOverlayYield()
    }, 3500)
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
