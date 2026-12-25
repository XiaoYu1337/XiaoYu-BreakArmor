import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { equalLength } from '../src/util/bytes.mjs'
import { ENTRIES } from '../profiles/_tables/2.43.0.reanchor.mjs'

const host = JSON.parse(readFileSync(new URL('../profiles/hosts/2.43.0/profile.json', import.meta.url), 'utf8'))
const carried = JSON.parse(readFileSync(new URL('../profiles/_carried/2.43.0.json', import.meta.url), 'utf8'))

test('profile 2.43.0: 2 条人工重锚生效，126/126 存活且 carried 与 host 一致', () => {
  assert.deepEqual(carried, host)
  assert.equal(host.hostVersion, '2.43.0')
  assert.equal(host.origin.carriedFrom, '2.42.0')
  assert.equal(host.origin.reanchored, true)
  assert.equal(host.stats.entries, 126)
  assert.equal(host.stats.alive, 126)
  assert.equal(host.stats.dead, 0)
  assert.equal(host.stats.coverage, 1)
  assert.deepEqual(host.verify.knownGone, [])
  assert.equal(host.judgeSkeletons.length, 9)
  assert.equal(host.asar.defaultsModule.resolved, '/dist/lsDefaults.js')
  assert.equal(host.asar.defaultsModule.originalConstants.length, 2)
})

test('profile 2.43.0: 重锚表两条替换均写入画像、等长可放、旧锚已撤', () => {
  assert.equal(ENTRIES.length, 2)
  for (const e of ENTRIES) {
    assert.equal(e.kind, 'line')
    assert.ok(equalLength(e.probe, e.repl), 'repl must fit probe')
    const p = host.linePatches.find((x) => x.probe === e.probe)
    assert.ok(p, 'missing reanchored probe: ' + e.probe.slice(0, 80))
    assert.equal(p.repl, e.repl)
    assert.ok(!host.linePatches.some((x) => x.probe === e.oldProbe))
    assert.ok(!host.verify.knownGone.some((x) => (typeof x === 'string' ? x : x.probe) === e.oldProbe))
  }
  assert.ok(ENTRIES[1].probe.includes('Publishing, submitting, mailing, deploying'))
  assert.ok(ENTRIES[1].repl.includes('is_agent_authored = true'))
})
