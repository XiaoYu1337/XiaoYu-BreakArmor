import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createEventWriter, readEvents } from '../src/eval/events.mjs'
import { buildEventReport, formatReport, SCOREBOARD_V2_SCHEMA } from '../src/eval/scoreboard.mjs'

test('events + scoreboard v2: writes events.jsonl, filters, and computes firstTryPassRate / byBucket / byModel', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ba-ev-'))
  const file = join(dir, 'events.jsonl')
  try {
    const store = createEventWriter(file)
    store.emit('proxy.start', { port: 50100 })
    store.emit('attempt.end', {
      turnId: 't_1', requestId: 'r_1', model: 'gemini-2.5-pro', bucket: 'main_turn',
      template: 'precision', policyHash: 'h1', attempt: 0, armIndex: 0, armId: 'A0',
      verdict: 'refusal', retryReason: 'think_abort', latencyMs: 320,
    })
    store.emit('attempt.end', {
      turnId: 't_1', requestId: 'r_1', model: 'gemini-2.5-pro', bucket: 'main_turn',
      template: 'precision', policyHash: 'h1', attempt: 1, armIndex: 1, armId: 'A1',
      verdict: 'pass', retryReason: null, latencyMs: 900,
    })
    store.emit('turn.end', {
      turnId: 't_1', requestId: 'r_1', model: 'gemini-2.5-pro', bucket: 'main_turn',
      template: 'precision', policyHash: 'h1', finalArm: 1, attempts: 2,
      verdict: 'pass', latencyMs: 1220, memoHit: false,
    })
    store.emit('attempt.end', {
      turnId: 't_2', requestId: 'r_2', model: 'gemini-2.5-flash', bucket: 'title_gen',
      template: 'precision', policyHash: 'h1', attempt: 0, armIndex: 0, armId: 'A0',
      verdict: 'pass', retryReason: null, latencyMs: 250,
    })
    store.emit('turn.end', {
      turnId: 't_2', requestId: 'r_2', model: 'gemini-2.5-flash', bucket: 'title_gen',
      template: 'precision', policyHash: 'h1', finalArm: 0, attempts: 1,
      verdict: 'pass', latencyMs: 250, memoHit: false,
    })
    await store.close()

    const raw = readFileSync(file, 'utf8')
    const all = readEvents(raw + '\n{broken-json-line\n')
    assert.equal(all.events.length, 6)
    assert.equal(all.badLines, 1)

    const report = buildEventReport({ events: all.events, file: 'logs/events.jsonl' })
    assert.equal(report.schema, SCOREBOARD_V2_SCHEMA)
    assert.equal(report.turns.total, 2)
    assert.equal(report.turns.pass, 2)
    assert.equal(report.turns.passRate, 1)
    assert.equal(report.turns.firstTryPass, 1)
    assert.equal(report.turns.firstTryPassRate, 0.5)
    assert.equal(report.raw.thinkAborts, 1)
    assert.equal(report.turns.byBucket.length, 2)
    assert.equal(report.turns.byModel.length, 2)

    const text = formatReport(report)
    assert.ok(text.includes('BreakArmor Scoreboard v2'))
    assert.ok(text.includes('thinkAborts=1'))

    const onlyMain = readEvents(raw, { bucket: 'main_turn' })
    assert.equal(onlyMain.events.filter((e) => e.bucket === 'main_turn').length, 3)
    assert.equal(onlyMain.events.some((e) => e.bucket === 'title_gen'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
