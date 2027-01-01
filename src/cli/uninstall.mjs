// uninstall：固定顺序逆放 —— binary → asar → rules → skills → hooks → baseline → 停代理 → 清戳
import { join } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { writeJson } from '../util/fs.mjs'
import { clearStamp, readStamp } from '../state/stamp.mjs'
import { loadProfile } from '../host/profile.mjs'
import { isRunning, launchApp } from '../util/launch.mjs'
import * as baseline from '../layers/baseline.mjs'
import * as rules from '../layers/rules.mjs'
import * as skills from '../layers/skills.mjs'
import * as hooks from '../layers/hooks.mjs'
import * as ide from '../layers/ide.mjs'
import * as binary from '../layers/binary.mjs'
import { stopDivert } from './divert.mjs'

export async function run(cfg, { flags }) {
  const prof = await loadProfile(cfg)
  const plan = ['binary', 'asar', 'rules', 'skills', 'hooks', 'baseline', '停代理', '清戳']
  log.info('卸载顺序：' + plan.join(' → '))
  if (!flags.apply) { log.warn('dry-run；加 --apply 执行'); return EXIT.ACTION }

  const appRunning = isRunning()
  if (appRunning) {
    log.warn('应用在运行：binary 层仍可能被占，失败会报错而不是静默')
  }

  const b = binary.rollback(cfg, prof.ok ? prof.profile : null)
  log[b.restored ? 'ok' : 'warn']('binary: ' + (b.restored ? '已还原' : b.reason))

  const a = ide.rollback(cfg)
  log[a.restored ? 'ok' : 'warn']('asar: ' + (a.restored ? '已还原' : a.reason))

  const r = rules.rollback(cfg)
  log[r.restored ? 'ok' : 'warn']('rules: ' + (r.restored ? '已还原' : r.reason))

  const sk = skills.rollback(cfg)
  log.ok(`skills: 移除 ${sk.removed.length} 个，恢复旧 Skill ${sk.restoredLegacy.length} 个`)
  if (sk.skipped.length) log.warn('skills: 保留同名陌生文件 ' + sk.skipped.join(','))

  const h = hooks.rollback(cfg)
  log.ok('hooks: 处理 ' + h.length + ' 个目标')

  const bl = baseline.rollback(cfg)
  log[bl.restored ? 'ok' : 'warn']('baseline: ' + (bl.restored ? '已还原' : bl.reason))

  await stopDivert(cfg)
  log.ok('divert: 已停')

  clearStamp(cfg)
  // 卸载标记：看门狗看见它就绝不自愈（否则 3 分钟后会把装甲又装回来）
  try { writeJson(join(cfg.stateDir, 'armor-off'), { at: new Date().toISOString() }) } catch {}
  log.ok('戳已清')
  log.warn('需要重启 Antigravity 才回到未装甲状态')
  return EXIT.OK
}
