import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openAsar } from '../src/host/asar/read.mjs'
import { injectBadge, MARK, BADGE_JS, badgeJs, logoSrc, TARGET_ENTRY, HUB_RE, TEXT } from '../src/layers/badge.mjs'
import { buildAsar } from './_helpers.mjs'

const asarWith = (main) => {
  const p = join(tmpdir(), 'badge-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.asar')
  writeFileSync(p, buildAsar({ packed: { [TARGET_ENTRY]: Buffer.from(main) } }))
  return openAsar(p)
}

test('角标：注入后带标记且只注入一次', () => {
  const r1 = injectBadge(asarWith('console.log("main")\n'))
  assert.equal(r1.changed, true)
  const text = r1.override.toString('utf8')
  assert.ok(text.includes(MARK))
  assert.ok(text.includes('web-contents-created'))
  assert.ok(text.includes(TEXT))
  assert.equal(injectBadge(asarWith(text)).changed, false)
})

test('角标：缺 main.js 时明确失败', () => {
  const p = join(tmpdir(), 'badge2-' + Date.now() + '.asar')
  writeFileSync(p, buildAsar({ packed: { '/x.js': Buffer.from('1') } }))
  const r = injectBadge(openAsar(p))
  assert.equal(r.ok, false)
  assert.equal(r.why, 'main-missing')
})

test('角标脚本语法合法，采用暗色半透明磨砂风格，不用荧光绿', () => {
  const js = badgeJs('')
  assert.doesNotThrow(() => new Function(js))
  assert.match(js, /rgba\(18,22,28,\.76\)/)
  assert.match(js, /backdrop-filter:blur\(14px\)/)
  assert.match(js, /rgba\(16,20,26,\.86\)/)
  assert.match(js, /ag-dot/)
  assert.match(js, /ag-title/)
  assert.doesNotMatch(js, /#39FF14/)
})

test('角标支持可拖拽定位、边缘吸附、折叠圆点与弹窗自动避让', () => {
  const js = badgeJs('')
  assert.match(js, /onpointerdown/)
  assert.match(js, /agarmor:widget:v1/)
  assert.match(js, /ag-collapsed/)
  assert.match(js, /reset_pos/)
  assert.match(js, /checkOverlayYield/)
  assert.match(js, /\.agy-overlay-item/)
  assert.match(js, /ag-yield/)
})

test('角标性能优化：MutationObserver 仅看顶层节点，不跑全树 body* 遍历', () => {
  const js = badgeJs('')
  assert.match(js, /subtree:\s*false/)
  assert.doesNotMatch(js, /subtree:\s*true/)
  assert.doesNotMatch(js, /querySelectorAll\(['"]body, body \*['"]\)/)
})

test('角标控制台面板：对接 /__agarmor_widget 与回退口，含模型/遥测/快捷控制与 GitHub 链接', () => {
  const js = badgeJs('', { proxyBase: 'http://127.0.0.1:51234' })
  assert.ok(js.includes('http://127.0.0.1:51234/__agarmor_widget'))
  assert.ok(js.includes('http://127.0.0.1:51234/__agarmor_template'))
  assert.match(js, /agarmor-template-menu/)
  assert.match(js, /data-agarmor-tpl/)
  assert.match(js, /data-agarmor-act="bypass"/)
  assert.match(js, /data-agarmor-act="watermark"/)
  assert.match(js, /data-agarmor-act="clear_memo"/)
  assert.match(js, /recentTurns/)
  assert.ok(js.includes('https://github.com/XiaoYu1337/XiaoYu-BreakArmor'))
  assert.ok(!js.includes('window.open('))
})

test('背景图：整窗铺满（cover）、压暗保可读、不吃点击且支持显隐回退', () => {
  const js = badgeJs('data:image/webp;base64,AAAA')
  assert.match(js, /agarmor-watermark/)
  assert.match(js, /img\.src = LOGO/)
  assert.match(js, /pointer-events:none/)
  assert.match(js, /object-fit:cover/, '背景图要铺满窗口，不是按原尺寸居中')
  assert.match(js, /radial-gradient/, '四周压暗，正文才读得清')
  assert.match(js, /restoreAppBackground/)
  assert.doesNotMatch(js, /max-width:100%/, '旧的 logo 居中规则必须去掉')
})

test('水印图：base64 资源存在且可读', () => {
  const src = logoSrc()
  assert.ok(src.startsWith('data:image/webp;base64,'), '应能读到 logo base64')
  assert.ok(src.length > 10000, 'logo 太小了，可能没打包进去')
})

test('兼容导出：BADGE_JS 仍是字符串', () => {
  assert.equal(typeof BADGE_JS, 'string')
  assert.ok(BADGE_JS.includes('agarmor-badge'))
})

test('角标：2.41.1 的本地 Hub 走 http，也能命中注入 URL 规则', () => {
  const re = new RegExp(HUB_RE)
  assert.ok(re.test('http://127.0.0.1:22028/'))
  assert.ok(re.test('https://127.0.0.1:22028/#t=abc'))
  assert.ok(re.test('http://[::1]:22028/'))
  assert.ok(!re.test('http://127.0.0.1.evil.example/'))
})

test('角标：旧版本注入块（含 v18 / v20 / v21）会被新版本替换，不叠加两份', () => {
  for (const old of ['/* agarmor-badge v18 */', '/* agarmor-badge v20 */', '/* agarmor-badge v21 */']) {
    const r = injectBadge(asarWith(`console.log("main")\n${old}\nOLD_INJECTION\n`))
    assert.equal(r.changed, true)
    const text = r.override.toString('utf8')
    assert.ok(text.includes(MARK))
    assert.ok(!text.includes(old))
  }
})
