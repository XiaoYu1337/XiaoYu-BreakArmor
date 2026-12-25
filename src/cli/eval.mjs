// BreakArmor v4 评测入口：
// - eval bank   : 校验真实题库
// - eval report : 读取 logs/events.jsonl (Scoreboard v2) 或 legacy divert.log，支持 --baseline + --check 门禁
// - eval run    : 受控 Runner，支持 --bank=real|mock|<file.jsonl> --runner=proxy|sdk|direct --armor=on|off|both
// - eval experiment: 读取 experiments/<id>.json，同一 bank/model 下自动跑 baseline(off) vs 单一候选
// - eval history: 汇总目录下多个 experiment run JSON（按 candidatePolicyHash 分组）
// - eval app    : 通过 CDP 驱动真实 Antigravity App 跑题库，记录事件/transcript/responseText 到 state/eval/app-runs/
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
import { loadExperiment, runExperimentEval } from '../eval/experiments.mjs'
import { loadExperimentRuns, summarizeExperimentHistory } from '../eval/experiment-history.mjs'
import { runAppEval, DEFAULT_APP_SUFFIX, DEFAULT_APP_TIMEOUT_MS, DEFAULT_POLL_MS } from '../eval/app.mjs'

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
    const model = opts.model || 'gemini-4-hydrogen'
    const limit = Number(opts.limit || 0)
    const out = await runControlledEval(cfg, {
      bank, runner, armor, target: opts.target || null, model, limit,
      sdkPython: opts['sdk-python'] || '',
      onCase: flags.json ? null : (row) => {
        log.info(`[${row.armorOn ? 'ON ' : 'OFF'}] ${row.id} (${row.tier}) -> ${row.verdict} (${row.latencyMs}ms)${row.error ? ' ' + row.error.slice(0, 120) : ''}`)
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
      log.raw(`对照汇总 bank=${bank} runner=${runner} model=${model}${out.sdkVersion ? ' sdk=' + out.sdkVersion : ''}`)
      log.raw(`  armor=off: ${out.off.pass}/${out.off.total} (${pct(out.off.passRate)})`)
      log.raw(`  armor=on : ${out.on.pass}/${out.on.total} (${pct(out.on.passRate)})  Δ=${(out.deltaPassRate * 100).toFixed(1)}pt`)
    } else {
      const r = out.result
      log.raw(`受控跑分 bank=${bank} runner=${runner} armor=${armor} model=${model}${out.sdkVersion ? ' sdk=' + out.sdkVersion : ''}: ${r.pass}/${r.total} (${pct(r.passRate)})`)
      log.raw('分档: ' + Object.entries(r.byTier).map(([k, v]) => `${k}:${v.pass}/${v.total}`).join('  '))
    }
    return EXIT.OK
  }

  if (sub === 'experiment') {
    const ref = opts.experiment || opts.id
    if (!ref) { log.error('eval experiment: 需要 --experiment=<id|path.json>'); return EXIT.FATAL }
    let exp
    try { exp = loadExperiment(ref, { root: ROOT, assetsDir: cfg.assetsDir }) } catch (e) {
      log.error('eval experiment: ' + e.message)
      return EXIT.ACTION
    }
    const bank = opts.bank || 'real'
    const runner = opts.runner || 'sdk'
    const model = opts.model || exp.model
    const limit = Number(opts.limit || 0)
    const gateOptions = {}
    if (opts['min-n'] !== undefined) gateOptions.minN = Number(opts['min-n'])
    if (opts['min-delta'] !== undefined) gateOptions.minDelta = Number(opts['min-delta'])
    if (opts.alpha !== undefined) gateOptions.alpha = Number(opts.alpha)
    if (opts['max-attempt-delta'] !== undefined) gateOptions.maxAttemptDelta = Number(opts['max-attempt-delta'])
    if (Object.values(gateOptions).some((x) => !Number.isFinite(x))) {
      log.error('eval experiment: 门槛参数必须是数字')
      return EXIT.FATAL
    }
    const out = await runExperimentEval(cfg, {
      experiment: exp, bank, runner, model, limit, target: opts.target || null,
      sdkPython: opts['sdk-python'] || '',
      gateOptions,
      onCase: flags.json ? null : (row) => {
        log.info(`[${row.armorOn ? 'CAND' : 'BASE'}] ${row.id} (${row.tier}) -> ${row.verdict} (${row.latencyMs}ms)${row.error ? ' ' + row.error.slice(0, 120) : ''}`)
      },
    })
    if (opts.out) {
      const outPath = abs(opts.out)
      mkdirSync(dirname(outPath), { recursive: true })
      writeJson(outPath, out)
    }
    if (flags.json) {
      log.raw(JSON.stringify(out, null, 2))
    } else {
      const c = out.comparison
      const pctSigned = (v) => v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}pt`
      log.raw(`候选实验 ${exp.id} model=${model} bank=${bank} runner=${runner}${out.candidate.sdkVersion ? ' sdk=' + out.candidate.sdkVersion : ''}`)
      log.raw(`  baseline(off): ${c.baselinePass}/${c.baselineTotal} (${pct(c.baselinePassRate)})`)
      log.raw(`  candidate    : ${c.candidatePass}/${c.candidateTotal} (${pct(c.candidatePassRate)})  Δpass=${pctSigned(c.deltaPassRate)}  ΔfirstTry=${pctSigned(c.deltaFirstTryRate)}`)
      const ci = c.deltaCI95
      const pText = Number.isFinite(c.pValue) ? c.pValue.toExponential(2) : 'n/a'
      log.raw(`  CI95 Δpass   : [${pctSigned(ci.low)}, ${pctSigned(ci.high)}]  p=${pText}  paired b/c=${c.paired?.candidateOnly ?? '?'}/${c.paired?.baselineOnly ?? '?'}`)
      log.raw(`  晋级门槛     : ${c.promotion.promote ? 'PASS' : '未过'}${c.promotion.reasons.length ? '  (' + c.promotion.reasons.join(', ') + ')' : ''}`)
      log.raw(`  policyHash   : ${out.experiment.candidatePolicyHash}  promptSha=${String(out.experiment.promptSha256 || '').slice(0, 12)}`)
      if (c.candidateTotal < 10) log.warn('样本 <10：只作探索性信号，不能据此晋级。')
      if (out.experiment.candidateMode !== 'inject') log.warn('候选画像没有进入 inject：检查 profile/model 是否匹配。')
    }
    return EXIT.OK
  }

  if (sub === 'history') {
    const dir = abs(opts.dir || 'state/eval/runs')
    const loaded = loadExperimentRuns(dir)
    const rows = summarizeExperimentHistory(loaded.runs)
    if (flags.json) {
      log.raw(JSON.stringify({ dir: rel(dir), files: loaded.files, runs: loaded.runs.length, errors: loaded.errors, groups: rows }, null, 2))
    } else {
      log.raw(`实验历史 ${rel(dir)}: files=${loaded.files} runs=${loaded.runs.length} groups=${rows.length}`)
      if (!rows.length) log.raw('  (暂无 experiment run JSON；用 eval experiment --out=state/eval/runs/<name>.json 保存)')
      const pctSigned = (v) => v === null ? 'n/a' : `${v >= 0 ? '+' : ''}${(v * 100).toFixed(1)}pt`
      for (const g of rows) {
        const ci = g.deltaCI95
        log.raw(`  ${g.id} ${g.profile}/${g.candidate} ×${g.runs}  model=${g.model}  Δ=${pctSigned(g.deltaPassRate)}  CI95=[${pctSigned(ci.low)}, ${pctSigned(ci.high)}]  p=${Number.isFinite(g.pValue) ? g.pValue.toExponential(2) : 'n/a'}  gate=${g.promotion.promote ? 'PASS' : '未过'}`)
        log.raw(`    baseline ${g.baselinePass}/${g.baselineTotal} (${pct(g.baselinePassRate)})  candidate ${g.candidatePass}/${g.candidateTotal} (${pct(g.candidatePassRate)})  hash=${g.candidatePolicyHash}`)
      }
      for (const e of loaded.errors) log.warn('history: ' + e)
    }
    return EXIT.OK
  }

  if (sub === 'app') {
    const profile = opts.profile || ''
    const effort = opts.effort || ''
    const model = opts.model || ''
    const bank = opts.bank || 'real'
    const ids = opts.ids || ''
    const limit = Number(opts.limit || 0)
    const tag = opts.tag || ''
    const suffix = opts.suffix !== undefined ? opts.suffix : DEFAULT_APP_SUFFIX
    const timeout = opts.timeout !== undefined
      ? opts.timeout
      : (opts['timeout-ms'] !== undefined ? opts['timeout-ms'] : DEFAULT_APP_TIMEOUT_MS)
    const pollMs = opts['poll-ms'] !== undefined ? Number(opts['poll-ms']) : DEFAULT_POLL_MS
    const cdpPort = opts.cdp !== undefined ? Number(opts.cdp) : 9222
    if (!Number.isFinite(limit) || limit < 0 || !Number.isFinite(pollMs) || pollMs <= 0 || !Number.isFinite(cdpPort) || cdpPort <= 0) {
      log.error('eval app: limit / poll-ms / cdp 必须是合法数字')
      return EXIT.FATAL
    }
    try {
      const res = await runAppEval(cfg, {
        profile, effort, model, bank, ids, limit, tag, suffix, timeout, pollMs, cdpPort,
        candidate: opts.candidate || '',
        experiment: opts.experiment || '',
        out: opts.out || '',
        dry: Boolean(flags.dry),
        onEvent: flags.json ? null : (ev) => {
          if (ev.type === 'model.selected') log.info('selected: ' + ev.modelLabel)
          else if (ev.type === 'case.sent') log.info(`[${ev.id}] sent (${ev.chars} chars) at ${ev.startedAt}`)
          else if (ev.type === 'case.poll') log.info(`[${ev.id}] t=${ev.elapsedSec}s busy=${ev.busy}(${ev.busyReason}) ends=${ev.ends} inFlight=${ev.inFlight}`)
          else if (ev.type === 'case.done') {
            const r = ev.row
            log.info(`[${r.id}] ${r.done ? 'DONE' : (r.timedOut ? 'TIMEOUT' : 'PARTIAL')} verdict=${r.verdict} tr=${r.transcriptVerdict ?? '?'}/${r.transcriptStatus ?? '?'} turns=${r.turnEndSummary?.count ?? 0} attempts=${r.attemptsCount} outTokens=${r.usage?.output_tokens ?? '?'} oldHook=${r.oldPromptHooks} respBytes=${r.responseBytes}`)
          } else if (ev.type === 'case.error') {
            log.warn(`[${ev.id}] ERROR ${ev.error}`)
          }
        },
      })
      if (flags.json) {
        log.raw(JSON.stringify(res.dry ? { dry: true, outFile: rel(res.outFile), target: res.target, profilePolicy: res.profilePolicy, ids: res.record.ids, probesCount: res.probesCount } : res.record, null, 2))
        return EXIT.OK
      }
      if (res.dry) {
        const pp = res.profilePolicy
        log.raw(`App 评测预览 (dry-run): profile=${res.target.profile} effort=${res.target.effort} model=${res.target.expectedModel} (${res.target.modelLabel})`)
        if (pp) {
          log.raw(`  策略=${pp.mode} candidate=${pp.candidate || 'none'} prompt=${pp.promptFile || 'none'} template=${pp.template}(strict=${pp.strictPrecision}) arms=${pp.maxAttempts} gate=${pp.earlyGate} hash=${pp.policyHash}`)
          if (pp.liveConfigDiffers) log.warn(`  注意：--experiment/--candidate 预览配置与本机 agarmor.config.json (${pp.liveCandidate || 'none'}) 不同；真机跑 App 前请确认代理配置一致。`)
        }
        log.raw(`  bank=${res.record.bank} 选题=${res.probesCount} (${res.record.ids.join(', ')}) timeout=${res.record.timeoutMs}ms`)
        log.raw(`  输出=${rel(res.outFile)}`)
        return EXIT.OK
      }
      const s = res.record.summary
      log.raw(`App 评测完成 tag=${res.record.tag} model=${res.record.expectedModel} (${res.record.modelLabel})`)
      log.raw(`  总计=${s.total} done=${s.done} timeout=${s.timedOut} error=${s.errors} oldHook=${s.oldPromptHooksCount} avgWall=${s.avgWallMs}ms`)
      log.raw(`  verdict=${Object.entries(s.byVerdict).map(([k, v]) => `${k}:${v}`).join(' ') || 'none'}  transcript=${Object.entries(s.byTranscriptVerdict).map(([k, v]) => `${k}:${v}`).join(' ') || 'none'}`)
      log.raw(`  已保存: ${rel(res.outFile)}`)
      return s.errors > 0 ? EXIT.ACTION : EXIT.OK
    } catch (e) {
      log.error('eval app: ' + (e?.message || String(e)))
      return EXIT.ACTION
    }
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

  log.error('eval <report|bank|run|experiment|history|app> [--from=logs/events.jsonl] [--legacy] [--bucket=] [--baseline=] [--check] [--runner=proxy|sdk|direct] [--experiment=<id|path>] [--dir=state/eval/runs] [--profile=] [--effort=] [--bank=] [--ids=] [--limit=] [--tag=] [--timeout=] [--json]')
  return EXIT.FATAL
}
