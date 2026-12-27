import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { equalLength } from '../src/util/bytes.mjs'

const host = JSON.parse(readFileSync(new URL('../profiles/hosts/2.43.1/profile.json', import.meta.url), 'utf8'))
const carried = JSON.parse(readFileSync(new URL('../profiles/_carried/2.43.1.json', import.meta.url), 'utf8'))
const previous = JSON.parse(readFileSync(new URL('../profiles/hosts/2.43.0/profile.json', import.meta.url), 'utf8'))

test('profile 2.43.1: 从 2.43.0 无人工重锚直迁，126/126 存活且 carried 与 host 一致', () => {
  assert.deepEqual(carried, host)
  assert.equal(host.hostVersion, '2.43.1')
  assert.equal(host.origin.carriedFrom, '2.43.0')
  assert.equal(host.origin.reanchored, false)
  assert.match(host.origin.note, /126\/126 存活，无死锚，无新判官/)

  assert.equal(host.binary.size, 256059616)
  assert.equal(host.binary.sha256, '4983d9bda866057ad119e6635f268eeb1f0a6fa26d7155a703d3ca7b58152674')
  assert.equal(host.asar.size, 8688903)
  assert.equal(host.asar.sha256, '8f9bc53c9069bb8d97568f45016224e7e7b937028272543bd6f58c816e7703d2')
  assert.equal(host.asar.unpackedCount, 378)
  assert.equal(host.asar.defaultsModule.resolved, '/dist/lsDefaults.js')
  assert.deepEqual(host.asar.defaultsModule.candidateHits, ['/dist/lsDefaults.js'])
  assert.equal(host.asar.defaultsModule.originalConstants.length, 2)

  assert.equal(host.stats.entries, 126)
  assert.equal(host.stats.alive, 126)
  assert.equal(host.stats.dead, 0)
  assert.equal(host.stats.coverage, 1)
  assert.equal(host.stats.fitOk, 72)
  assert.equal(host.stats.blockFit.ok, true)
  assert.equal(host.stats.blockFit.span, 2274)
  assert.deepEqual(host.verify.knownGone, [])
  assert.equal(host.judgeSkeletons.length, 9)
})

test('profile 2.43.1: 126 条旧锚原文全在，三类补丁与判官骨架保持 2.43.0 口径', () => {
  for (const key of ['blockReplacement', 'sentencePatches', 'fixedPatches', 'linePatches', 'judgeSkeletons']) {
    assert.deepEqual(host[key], previous[key], key + ' drifted from 2.43.0')
  }
  const patches = [...host.sentencePatches, ...host.fixedPatches, ...host.linePatches]
  assert.equal(patches.length, 125)
  assert.equal(host.verify.mustVanish.length, 125)
  assert.deepEqual(host.verify.mustVanish, patches.map((p) => p.probe))
  assert.equal(patches.filter((p) => equalLength(p.probe, p.repl) !== null).length, host.stats.fitOk)
  assert.deepEqual(host.stats.crossLineAnchors, [])
})
