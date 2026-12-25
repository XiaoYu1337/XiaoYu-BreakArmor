import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { summarizeExperimentHistory, loadExperimentRuns } from '../src/eval/experiment-history.mjs'

const run = (generatedAt, id, hash, bp, bt, cp, ct) => ({
  schema: 'agarmor.experiment.run/1', generatedAt,
  experiment: { id, profile: 'helium', candidate: id, model: 'gemini-helium-xhigh', candidatePolicyHash: hash, promptSha256: 'p'.repeat(64) },
  comparison: { baselineTotal: bt, baselinePass: bp, candidateTotal: ct, candidatePass: cp, deltaPassRate: (ct ? cp / ct : 0) - (bt ? bp / bt : 0) },
})

test('experiment history：同 candidatePolicyHash 聚合多 run，不同 hash 分组，附 Wilson/CI/门禁', () => {
  const runs = [
    run('2026-12-24T00:00:00Z', 'helium-neutral-v1', 'hashA', 4, 10, 7, 10),
    run('2026-12-24T01:00:00Z', 'helium-neutral-v1', 'hashA', 6, 10, 11, 10),
    run('2026-12-24T02:00:00Z', 'helium-neutral-v1', 'hashB', 5, 10, 6, 10),
  ]
  const rows = summarizeExperimentHistory(runs)
  assert.equal(rows.length, 2)
  const a = rows.find((x) => x.candidatePolicyHash === 'hashA')
  assert.equal(a.runs, 2)
  assert.equal(a.baselineTotal, 20)
  assert.equal(a.candidateTotal, 20)
  assert.equal(a.baselinePass, 10)
  assert.equal(a.candidatePass, 18)
  assert.equal(a.deltaPassRate, 0.4)
  assert.equal(a.history.length, 2)
  assert.equal(a.lastAt, '2026-12-24T01:00:00Z')
  assert.equal(a.promotion.promote, true)
  assert.ok(a.deltaCI95.low > 0)
  assert.ok(a.pValue < 0.05)
  const b = rows.find((x) => x.candidatePolicyHash === 'hashB')
  assert.equal(b.runs, 1)
})

test('experiment history：读取目录时跳过非 run JSON、坏 JSON 记错误不崩', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-history-'))
  writeFileSync(join(dir, 'good.json'), JSON.stringify(run('2026-12-24T00:00:00Z', 'helium-neutral-v1', 'hashA', 0, 1, 1, 1)))
  writeFileSync(join(dir, 'bad.json'), '{broken')
  writeFileSync(join(dir, 'other.json'), JSON.stringify({ schema: 'other', x: 1 }))
  const loaded = loadExperimentRuns(dir)
  assert.equal(loaded.files, 3)
  assert.equal(loaded.runs.length, 1)
  assert.equal(loaded.errors.length, 1)
  assert.match(loaded.errors[0], /bad\.json/)
})
