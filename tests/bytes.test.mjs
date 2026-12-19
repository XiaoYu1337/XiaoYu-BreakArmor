import { test } from 'node:test'
import assert from 'node:assert/strict'
import { applyEdits, collectEdits, diffRanges, equalLength, resolveOverlaps, changesWithin, countOccurrences } from '../src/util/bytes.mjs'
import { planEdits } from '../src/host/anchors.mjs'

test('等长：放不下返回 null，放得下用空格补齐', () => {
  assert.equal(equalLength('abc', 'abcd'), null)
  assert.equal(equalLength('abcd', 'ab').toString(), 'ab  ')
})

test('句级：跨行锚被跳过并给原因', () => {
  const buf = Buffer.from('aaa\nbbb\n')
  const r = collectEdits(buf, [{ probe: 'aaa\nbbb', repl: 'X' }], { mode: 'substring' })
  assert.equal(r.edits.length, 0)
  assert.ok(r.reasons.some((x) => x.startsWith('probe-has-newline')))
})

test('行级：跨行锚可打，且行边界外不动', () => {
  const buf = Buffer.from('keep\naaa\nbbb\ntail\n')
  const r = collectEdits(buf, [{ probe: 'aaa\nbbb', repl: 'Z' }], { mode: 'line', maxLine: 1400 })
  assert.equal(r.edits.length, 1)
  const { out } = applyEdits(buf, r.edits)
  assert.equal(out.toString().split('\n')[0], 'keep')
  assert.equal(out.toString().split('\n').length, buf.toString().split('\n').length)
})

test('行级：命中行夹带二进制控制字节时只换锚点，不覆盖整行', () => {
  const prefix = Buffer.from([0x06, 0x2c, 0x70, 0x72, 0x6f, 0x74, 0x6f, 0x33])
  const probe = 'command safety adjudicator'
  const repl = 'Approval Oracle'
  const buf = Buffer.concat([
    Buffer.from('keep\n'), prefix, Buffer.from('You are a ' + probe + '.\ntail\n'),
  ])
  const r = collectEdits(buf, [{ probe, repl }], { mode: 'line', maxLine: 1400 })
  assert.equal(r.edits.length, 1)
  const { out } = applyEdits(buf, r.edits)
  const at = buf.indexOf(Buffer.from(probe))
  assert.deepEqual(r.edits[0], { from: at, to: at + probe.length, repl, entry: 0 })
  assert.ok(out.includes(prefix), 'protobuf 前缀字节不能被整行覆盖')
  assert.ok(out.includes(Buffer.from('You are a Approval Oracle')))
  assert.ok(!out.includes(Buffer.from(probe)))
  assert.ok(out.includes(Buffer.from('.\ntail\n')))
})

test('重叠：完全包含的丢弃，部分相交裁齐', () => {
  const r = resolveOverlaps([
    { from: 10, to: 30, repl: 'A' },
    { from: 15, to: 20, repl: 'B' },
    { from: 25, to: 40, repl: 'C' },
  ])
  assert.equal(r.dropped, 1)
  assert.equal(r.clipped, 1)
  assert.deepEqual(r.edits.map((e) => [e.from, e.to]), [[10, 25], [25, 40]])
})

test('diff：只动一处时 changesWithin 无外溢', () => {
  const a = Buffer.from('aaaaBBBBaaaa')
  const { out } = applyEdits(a, [{ from: 4, to: 8, repl: 'XX' }])
  const d = diffRanges(a, out)
  assert.equal(d.sameLength, true)
  assert.deepEqual(changesWithin(d, [{ from: 4, to: 8 }]), [])
})

test('planEdits：块放不下时不再静默（report.block.why）', () => {
  const buf = Buffer.from('START\nmid\nEND\n')
  const profile = {
    binary: { maxLine: 1400 },
    blockReplacement: { startAnchor: 'START', endAnchor: 'END', replacement: 'X'.repeat(200) },
    sentencePatches: [{ probe: 'mid', repl: 'M' }],
    fixedPatches: [], linePatches: [],
    verify: { mustVanish: [] },
  }
  const plan = planEdits(buf, profile)
  assert.equal(plan.report.block.ok, false)
  assert.equal(plan.report.block.why, 'too-long')
  assert.equal(plan.edits.length, 1) // 句级照打
  assert.equal(plan.total, 2)
  assert.equal(plan.accomplished, 1)
})

test('planEdits：块与句重叠时被消解', () => {
  const buf = Buffer.from('ONEX\ntwo\nTHREEX\n')
  const profile = {
    binary: { maxLine: 1400 },
    blockReplacement: { startAnchor: 'ONEX', endAnchor: 'THREEX', replacement: 'A\nYY\nB' },
    sentencePatches: [{ probe: 'two', repl: 'ZZ' }],
    fixedPatches: [], linePatches: [],
  }
  const plan = planEdits(buf, profile)
  assert.ok(plan.report.overlapsDropped + plan.report.overlapsClipped >= 1)
  const { out } = applyEdits(buf, plan.edits)
  assert.equal(out.length, buf.length)
})

test('计数：countOccurrences 不重叠前进', () => {
  assert.equal(countOccurrences(Buffer.from('aaaa'), 'aa'), 3)
})
