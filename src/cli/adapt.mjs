// adapt：没有当前宿主版本画像时，自动从 carried 画像直迁 + 高置信重锚。
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { adaptHost } from '../host/adapt.mjs'

export function run(cfg, { flags = {} } = {}) {
  const r = adaptHost(cfg, { apply: Boolean(flags.apply) })

  if (flags.json) {
    const { profile, ...rest } = r
    console.log(JSON.stringify(rest, null, 2))
    return r.ok ? EXIT.OK : EXIT.ACTION
  }

  if (r.already) {
    log.ok(`adapt: 已有 ${r.version} 画像，无需适配`)
    return EXIT.OK
  }
  if (!r.ok) {
    log.error('adapt: 无法自动适配 ' + (r.version || '') + (r.error ? '（' + r.error + '）' : ''))
    if (r.baseVersion) log.info('  出发点画像: ' + r.baseVersion)
    if (r.coverage != null) log.info(`  锚点覆盖: ${(r.coverage * 100).toFixed(1)}%`)
    for (const u of (r.unresolved || []).slice(0, 8)) {
      log.raw(`  未通过 ${u.kind || 'anchor'}: ${u.why || ''}  ${String(u.probe || '').slice(0, 80)}`)
    }
    if (r.newJudges?.length) {
      log.warn(`  相对上一版发现 ${r.newJudges.length} 条新判官段落（需 reanchor 人工复核）`)
      for (const p of r.newJudges.slice(0, 8)) log.raw('   + ' + String(p).slice(0, 100))
    }
    if (r.candidatePath) {
      log.info('  候选画像已留: ' + r.candidatePath)
      log.info('  人工流程: node scripts/build-profile.mjs → reanchor（详见 docs/05-版本适配.md）')
    }
    return EXIT.ACTION
  }

  const made = (r.repaired || []).length
  log.ok(`adapt: ${r.version} 可自动适配（base=${r.baseVersion}  ${r.profile.stats.alive}/${r.profile.stats.entries}  ${repairSummary(r)}）`)
  log.info(`  自动重锚 ${made} 条；新判官 ${r.newJudges?.length || 0} 条`)
  if (!flags.apply) {
    log.warn('dry-run；加 --apply 写入画像并存入 _carried')
  } else if (r.written) {
    log.ok('画像已写入，可继续跑 ensure --apply / install --apply')
  }
  return EXIT.OK
}

function repairSummary(r) {
  if (r.profile?.origin?.reanchored) return '已自动重锚'
  return '无死锚'
}
