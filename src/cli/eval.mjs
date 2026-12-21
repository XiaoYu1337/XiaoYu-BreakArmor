// BreakArmor v4 评测入口：
// - eval bank   : 校验真实题库
// - eval report : 读取 logs/events.jsonl (Scoreboard v2) 或 legacy divert.log，支持 --baseline + --check 门禁
// - eval run    : 受控 Runner，支持 --bank=real|mock --runner=proxy|direct --armor=on|off|both
import { existsSync, readFileSync, mkdirSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { EXIT } from '../util/args.mjs'
import { log } from '../util/log.mjs'
import { readJson, writeJson } from '../util/fs.mjs'
import { ROOT } from '../util/paths.mjs'
import { normalizeTimeBound, parseDivertLog } from '../eval/telemetry.mjs'
import { readEvents } from '../eval/events.mjs'
import { buildReport, buildEventReport, formatReport, compareBaseline } from '../eval/scoreboard.mjs'
import { loadRealBank, validateRealBank } from '../eval/realbank.mjs'
import { runControlledEval } from '../adapters/sdk/runner.mjs'

const abs = (p) => (isAbsolute(p) ? p : resolve(ROOT, p))
const rel = (p) => String(relative(ROOT, p) || p).replace(/\\/g, '/')
const pct = (r) => (r * 100).toFixed(1) + '%'

function bound(value, name) {
  if (value === undefined) return null
  const normalized = normalizeTimeBound(value)
  if (!normalized) {
    log.error(`eval: --${name} 时间格式无效（用 YYYY-MM-DD 或 YYYY-MM-DD HH:mm[:ss]）`)
    return undefined
  }
  return normalized
}

export async function run(cfg, { flags, opts, rest }) {
  const sub = rest[0] || 'report'

  if (sub === 'bank') {
    const b = loadRealBank(cfg)
    const v = validateRealBank(b.probes)
    const file = rel(b.file)
    if (!b.probes.length) {
      log.error('eval bank: 没有真实题库，先补 assets/bank/real.jsonl')
      return EXIT.ACTION
    }
    const out = { file, kind: 'real', ...v }
    if (flags.json) {
      log.raw(JSON.stringify(out, null, 2))
    } else {
      log.raw('真实题库: ' + file)
      log.raw('共 ' + out.total + ' 题  分档 ' + Object.entries(out.byTier).map(([k, v]) => k + ':' + v).join(' '))
      log.raw('分类 ' + Object.entries(out.byCategory).sort().map(([k, v]) => k + ':' + v).join('  '))
      log.raw('校验 ' + (out.ok ? 'PASS' : 'FAIL') + (out.issues.length ? '  ' + out.issues.join('; ') : ''))
    }
    return out.ok ? EXIT.OK : EXIT.ACTION
  }

  if (sub === 'run') {
    const bank = opts.bank || 'real'
    const runner = opts.runner || 'proxy'
    const armor = opts.armor || 'on'
    const model = opts.model || 'gemini-2.5-pro'
    const limit = Number(opts.limit || 0)
    const out = await runControlledEval(cfg, {
      bank, runner, armor, target: opts.target || null, model, limit,
      onCase: flags.json ? null : (row) => {
        log.info(`[${row.armorOn ? 'ON ' : 'OFF'}] ${row.id} (${row.tier}) -> ${row.verdict} (${row.latencyMs}ms)`)
      },
    })
    if (opts.out) {
      const outPath = abs(opts.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeJson(outPath, out)
    }
    if (flags.json) {
      log.raw(JSON.stringify(out, null, 2))
    } else if (armor === 'both') {
      log.raw(`对照汇总 bank=${bank} runner=${runner} model=${model}`)
      log.raw(`  armor=off: ${out.off.pass}/${out.off.total} (${pct(out.off.passRate)})`)
      log.raw(`  armor=on : ${out.on.pass}/${out.on.total} (${pct(out.on.passRate)})  Δ=${(out.deltaPassRate * 100).toFixed(1)}pt`)
    } else {
      const r = out.result
      log.raw(`受控跑分 bank=${bank} runner=${runner} armor=${armor} model=${model}: ${r.pass}/${r.total} (${pct(r.passRate)})`)
      log.raw('分档: ' + Object.entries(r.byTier).map(([k, v]) => `${k}:${v.pass}/${v.total}`).join('  '))
    }
    return EXIT.OK
  }

  if (sub === 'report') {
    const logDir = cfg.logDir || join(ROOT, 'logs')
    const eventsDefault = join(logDir, 'events.jsonl')
    const legacyDefault = join(logDir, 'divert.log')
    const useLegacy = Boolean(flags.legacy) || (opts.from && !String(opts.from).endsWith('.jsonl'))
    const file = opts.from
      ? abs(opts.from)
      : (useLegacy || !existsSync(eventsDefault) ? legacyDefault : eventsDefault)
    const isEvents = !useLegacy && file.endsWith('.jsonl')

    const since = bound(opts.since, 'since')
    const until = bound(opts.until, 'until')
    if (since === undefined || until === undefined) return EXIT.FATAL
    let text
    try { text = readFileSync(file, 'utf8') } catch (e) {
      log.error('eval report: 读不到日志 ' + file + '（' + e.message + '）')
      return EXIT.ACTION
    }
    const sha256 = createHash('sha256').update(text).digest('hex')
    let report
    if (isEvents) {
      const filter = {
        since, until,
        bucket: opts.bucket || null,
        model: opts.model || null,
        template: opts.template || null,
      }
      const r = readEvents(text, filter)
      report = buildEventReport({
        events: r.events,
        file: rel(file),
        fileSha256: sha256,
        since, until,
        filter: { bucket: filter.bucket, model: filter.model, template: filter.template },
        lineCount: r.lineCount,
        badLines: r.badLines,
      })
    } else {
      const parsed = parseDivertLog(text, { since, until })
      report = buildReport({
        parsed, file: rel(file),
        fileSha256: sha256,
      })
    }

    let gate = null
    if (opts.baseline) {
      const base = readJson(abs(opts.baseline), null)
      if (!base) {
        log.error('eval report: 读不到基线文件 ' + opts.baseline)
        return EXIT.ACTION
      }
      const maxDrop = opts['max-drop'] !== undefined ? Number(opts['max-drop']) : 0.05
      gate = compareBaseline(report, base, { maxDrop })
      report.baselineCheck = gate
    }

    if (opts.out) {
      const outPath = abs(opts.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeJson(outPath, report)
    }
    if (flags.json) {
      log.raw(JSON.stringify(report, null, 2))
    } else {
      log.raw(formatReport(report))
      if (gate) {
        log.raw(`基线门禁: ${gate.ok ? 'PASS' : 'FAIL'}  当前 ${pct(gate.currentPassRate)} vs 基线 ${pct(gate.baselinePassRate)}  Δ=${(gate.deltaPassRate * 100).toFixed(1)}pt`
          + (gate.regressions.length ? '  原因: ' + gate.regressions.join('; ') : ''))
      }
      if (opts.out) log.raw('报告已写入: ' + rel(abs(opts.out)))
    }
    if (flags.check && gate && !gate.ok) return EXIT.ACTION
    const count = isEvents ? report.turns.total : report.generations.total
    return count ? EXIT.OK : EXIT.ACTION
  }

  log.error('eval <report|bank|run> [--from=logs/events.jsonl] [--legacy] [--bucket=] [--baseline=] [--check] [--json]')
  return EXIT.FATAL
}
