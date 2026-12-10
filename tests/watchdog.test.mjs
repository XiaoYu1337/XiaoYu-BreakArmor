import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runWatchdog, hostSignature, armorInstalled, armorOffPath } from '../src/cli/watchdog.mjs'

function cfgFor() {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-w-'))
  const stateDir = join(root, 'state')
  const logDir = join(root, 'logs')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(logDir, { recursive: true })
  return {
    root, stateDir, logDir,
    binaryPath: join(root, 'language_server.exe'),
    asarPath: join(root, 'app.asar'),
    divert: { port: 50199 },
    watchdog: { retryMs: 60_000 },
  }
}

function markInstalled(cfg) {
  mkdirSync(join(cfg.stateDir, 'stamp'), { recursive: true })
  writeFileSync(join(cfg.stateDir, 'stamp', 'applied.json'), JSON.stringify({
    layers: { binary: { hash: 'x' }, ide: { hash: 'y' } }, at: new Date().toISOString(),
  }))
}

const deps = (over = {}) => ({ isAlive: async () => true, startProxy: async () => {}, reconcile: () => 0, hostSignature: () => 'sig-A', ...over })

test('看门狗：卸载标记在 → 完全不动手', async () => {
  const cfg = cfgFor()
  markInstalled(cfg)
  writeFileSync(armorOffPath(cfg), '{}')
  let started = false
  const r = await runWatchdog(cfg, deps({ isAlive: async () => false, startProxy: async () => { started = true } }))
  assert.equal(r.off, true)
  assert.equal(started, false)
})

test('看门狗：没装过（无戳/已清戳）→ 不探活也不自愈', async () => {
  const cfg = cfgFor()
  assert.equal(armorInstalled(cfg), false)
  let touched = false
  const r = await runWatchdog(cfg, deps({ isAlive: async () => { touched = true; return false } }))
  assert.equal(r.skipped, 'not-installed')
  assert.equal(touched, false)
})

test('看门狗：代理掉线 → 原地拉起', async () => {
  const cfg = cfgFor()
  markInstalled(cfg)
  let started = 0
  const r = await runWatchdog(cfg, deps({ isAlive: async () => false, startProxy: async () => { started++ } }))
  assert.equal(started, 1)
  assert.ok(r.actions.includes('start-proxy'))
  assert.equal(r.ok, true)
})

test('看门狗：拉起失败要报出来，不静默', async () => {
  const cfg = cfgFor()
  markInstalled(cfg)
  const r = await runWatchdog(cfg, deps({ isAlive: async () => false, startProxy: async () => { throw new Error('port-busy') } }))
  assert.equal(r.ok, false)
  assert.match(r.actions.join(' '), /start-failed:port-busy/)
})

test('看门狗：第一次只记账，不立刻打补丁', async () => {
  const cfg = cfgFor()
  markInstalled(cfg)
  let reconciled = 0
  const r = await runWatchdog(cfg, deps({ reconcile: () => { reconciled++; return 0 } }))
  assert.equal(reconciled, 0)
  assert.ok(!r.actions.includes('reconcile:0'))
})

test('看门狗：宿主签名变了 → 自愈一次，之后同一签名不再动', async () => {
  const cfg = cfgFor()
  markInstalled(cfg)
  let reconciled = 0
  const d = deps({ reconcile: () => { reconciled++; return 0 } })
  await runWatchdog(cfg, { ...d, hostSignature: () => 'sig-A', now: 1_000_000 })   // 记账
  const r = await runWatchdog(cfg, { ...d, hostSignature: () => 'sig-B', now: 2_000_000 })
  assert.equal(reconciled, 1)
  assert.ok(r.actions.includes('reconcile:0'))
  const r2 = await runWatchdog(cfg, { ...d, hostSignature: () => 'sig-B', now: 3_000_000 })
  assert.equal(reconciled, 1, '签名已收敛，不该重复打补丁')
  assert.ok(!r2.actions.includes('reconcile:0'))
})

test('看门狗：自愈失败要留着重试（退避内不刷盘）', async () => {
  const cfg = cfgFor()
  markInstalled(cfg)
  let reconciled = 0
  const d = (sig, now, code) => ({
    ...deps({ reconcile: () => { reconciled++; return code }, hostSignature: () => sig }),
    now,
  })
  await runWatchdog(cfg, d('sig-A', 1_000_000, 0))            // 记账
  const r = await runWatchdog(cfg, d('sig-B', 2_000_000, 1)) // 失败
  assert.equal(r.ok, false)
  const r2 = await runWatchdog(cfg, d('sig-B', 2_030_000, 0))
  assert.equal(reconciled, 1, '退避窗内不重复尝试')
  assert.ok(r2.actions.includes('reconcile-wait'))
  const r3 = await runWatchdog(cfg, d('sig-B', 2_100_000, 0))
  assert.equal(reconciled, 2, '窗过了必须重试')
  assert.ok(r3.actions.includes('reconcile:0'))
  assert.equal(r3.ok, true)
})

test('看门狗：宿主签名 = exe/asar 的 size+mtime，改文件才变', () => {
  const cfg = cfgFor()
  writeFileSync(cfg.binaryPath, 'a')
  writeFileSync(cfg.asarPath, 'bb')
  const a = hostSignature(cfg)
  writeFileSync(cfg.asarPath, 'b'.repeat(100))
  const b = hostSignature(cfg)
  assert.notEqual(a, b)
  assert.equal(hostSignature(cfg), b)
})
