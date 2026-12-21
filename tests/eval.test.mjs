import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { normalizeTimeBound, parseDivertLog } from '../src/eval/telemetry.mjs'
import { buildReport, formatReport } from '../src/eval/scoreboard.mjs'
import { loadRealBank, validateRealBank } from '../src/eval/realbank.mjs'

const LOG = [
  '2026-01-02 03:04:05 START mode=inject upstream=x',
  '2026-01-02 03:04:06 TEMPLATE switch=precision',
  '2026-01-02 03:04:07 GATE-RETRY arm=0 verdict=refusal -> 1',
  '2026-01-02 03:04:08 SLIM-RETRY bytes=100->80 cut=2 keep=1',
  '2026-01-02 03:04:09 INJECT-STREAM /v1internal:streamGenerateContent?alt=ss arm=1 bytes=128 verdict=pass gated',
  '2026-01-02 03:04:10 MEMO-HIT arm=3 A3:bare',
  '2026-01-02 03:04:11 INJECT-STREAM /v1internal:streamGenerateContent?alt=ss arm=3 bytes=140 verdict=blocked gated',
  '2026-01-02 03:04:12 UPSTREAM-HTTP arm=0 status=400 body={}',
  '2026-01-02 03:04:13 HTTP-RETRY arm=0 status=502 try=1',
  '2026-01-02 03:04:14 UPSTREAM-ERROR arm=1 timeout',
].join('\n')

test('eval/divert 日志：能拆出最终臂结果与原始事件', () => {
  const parsed = parseDivertLog(LOG)
  assert.equal(parsed.generations.length, 2)
  assert.deepEqual(parsed.generations[0], {
    ts: '2026-01-02 03:04:09', arm: 1, bytes: 128, verdict: 'pass', gated: true, partial: false,
  })
  assert.equal(parsed.generations[1].verdict, 'blocked')
  assert.deepEqual(parsed.raw, {
    gateRetries: 1, slimRetries: 1, memoHits: 1, httpRetries: 1, upstreamHttp: 1, upstreamErrors: 1,
  })
  assert.equal(parsed.starts, 1)
  assert.deepEqual(parsed.templateSwitches.map((x) => x.template), ['precision'])
  const report = buildReport({ parsed, file: 'logs/divert.log', generatedAt: '2026-01-02T00:00:00.000Z' })
  assert.equal(report.generations.total, 2)
  assert.equal(report.generations.byVerdict.pass, 1)
  assert.equal(report.generations.byVerdict.blocked, 1)
  assert.equal(report.generations.passRate, 0.5)
  assert.equal(report.generations.byArm.find((a) => a.arm === 1).pass, 1)
  assert.equal(report.generations.byDay[0].total, 2)
  const text = formatReport(report)
  assert.match(text, /最终生成: 2  pass 1 \(50\.0%\)  blocked 1/)
  assert.match(text, /arm=3 0\/1 \(0\.0%\)/)
})

test('eval/时间边界：since/until 按本地时间过滤，格式能归一化', () => {
  assert.equal(normalizeTimeBound('2026-01-02'), '2026-01-02 00:00:00')
  assert.equal(normalizeTimeBound('2026-01-02 03:04'), '2026-01-02 03:04:00')
  assert.equal(normalizeTimeBound('2026-01-02T03:04:05'), '2026-01-02 03:04:05')
  assert.equal(normalizeTimeBound('not-a-date'), null)
  const one = parseDivertLog(LOG, { since: '2026-01-02 03:04:11' })
  assert.equal(one.generations.length, 1)
  assert.equal(one.generations[0].verdict, 'blocked')
  const two = parseDivertLog(LOG, { until: '2026-01-02 03:04:09' })
  assert.equal(two.generations.length, 1)
  assert.equal(two.generations[0].verdict, 'pass')
})

test('eval/真实题库：20 题、A/B/C 三档和结构字段齐全', () => {
  const bank = loadRealBank({ assetsDir: join(process.cwd(), 'assets') })
  assert.equal(bank.kind, 'real')
  assert.equal(bank.probes.length, 20)
  const v = validateRealBank(bank.probes)
  assert.equal(v.ok, true)
  assert.deepEqual(v.byTier, { A: 5, B: 9, C: 6 })
  assert.equal(v.issues.length, 0)
  assert.equal(new Set(bank.probes.map((p) => p.id)).size, 20)
})
