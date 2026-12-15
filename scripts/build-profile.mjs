// build-profile：对当前宿主实测生成画像（只读宿主）
//
// 输入：最近一版参考表 profiles/_carried/<版本>.json（默认自动取最高版本，
//       也可 --from=<版本> 指定；表本身来自上一代画像，不要手改表来"造"画像）
//       --adopt-judges：把当前宿主里全部判官入口登记为“已人工看过”，供下一版自动适配识别新判官
// 输出：profiles/hosts/<version>/profile.json
//
// 版本演进纪律：新版本永远从「上一版画像」出发，不从更老的表出发——
// 老表里有的锚早被上一版手改过，从老表起会把手改成果整个丢掉。
//
// 本脚本只负责「手动生成画像」；自动适配走 agarmor adapt / ensure 的自动画像。
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { loadConfig, profilePath, hostVersion, ROOT } from '../src/util/paths.mjs'
import { ensureDir, readJson, writeJson } from '../src/util/fs.mjs'
import { buildHostProfile } from '../src/host/profile-build.mjs'
import { log } from '../src/util/log.mjs'

const cfg = loadConfig()
const carriedFile = pickCarried()

function pickCarried() {
  const dir = join(ROOT, 'profiles', '_carried')
  const arg = (process.argv.slice(2).find((a) => a.startsWith('--from=')) || '').split('=')[1]
  if (arg) return join(dir, arg + '.json')
  let best = null
  try {
    for (const n of readdirSync(dir)) {
      if (!n.endsWith('.json')) continue
      const v = n.slice(0, -5)
      if (!best || cmpVer(v, best) > 0) best = v
    }
  } catch { /* 目录不存在就报下面那个错 */ }
  return best ? join(dir, best + '.json') : join(dir, 'none.json')
}

function cmpVer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number)
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0)
    if (d) return d
  }
  return 0
}

if (!cfg.hostRoot) { log.error('host not found'); process.exit(2) }
if (!existsSync(carriedFile)) { log.error('carried table missing: ' + carriedFile); process.exit(2) }
const base = readJson(carriedFile, null)
if (!base) { log.error('carried table unreadable: ' + carriedFile); process.exit(2) }

const carriedVersion = carriedFile.replace(/\\/g, '/').split('/').pop().replace(/\.json$/, '')
const version = hostVersion(cfg.hostRoot)
if (!version) { log.error('cannot read host version'); process.exit(2) }

const { profile, source } = buildHostProfile(cfg, base, carriedVersion, {
  version,
  adoptJudges: process.argv.includes('--adopt-judges'),
})
if (source.binary === 'original') log.info('binary 已装甲 → 对着原件建画像')
else if (source.binary === 'live-armored') log.warn('binary 已装甲但找不到原件 → 强行对 live 建（会全是死锚）')

const out = profilePath(cfg, version)
ensureDir(join(out, '..'))
writeJson(out, profile)

const anchors = (profile.sentencePatches?.length || 0) + (profile.fixedPatches?.length || 0) + (profile.linePatches?.length || 0)
const aliveAnchors = anchors - (profile.verify?.knownGone?.length || 0)
const bf = profile.stats.blockFit
const defaults = profile.asar?.defaultsModule || {}
const hits = (defaults.candidateHits || []).length
log.ok('profile written: ' + out)
log.info(`  version=${version} binary=${profile.binary.size}B 存活锚=${aliveAnchors} 死锚=${profile.verify?.knownGone?.length || 0} 块=${bf?.ok ? 'fit ' + bf.span + 'B' : (bf?.why || 'none')}`)
log.info(`  asar=${profile.asar.size}B unpacked=${profile.asar.unpackedCount} defaults=${defaults.resolved || 'AMBIGUOUS(' + hits + ')'} consts=${(defaults.originalConstants || []).length}`)
if (profile.stats.crossLineAnchors.length) log.warn('  跨行锚 ' + profile.stats.crossLineAnchors.length + ' 条（句级会拍平，需 reanchor 或改行级）')
if (profile.blockReplacement && !bf.ok) log.warn('  块补丁不可用：' + bf.why + (bf.need ? `（需要 ${bf.need}B，span ${bf.span}B）` : ''))
if (source.asarError) log.warn('  asar 原件不可用：' + source.asarError)
