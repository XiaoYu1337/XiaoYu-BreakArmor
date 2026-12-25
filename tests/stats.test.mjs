import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  wilsonInterval, newcombeDifference, twoProportionZ, mcnemarExact, pairedOutcomes, promotionGate,
} from '../src/eval/stats.mjs'

test('stats：Wilson 区间覆盖 0/0、全过、全败与普通比例', () => {
  assert.deepEqual(wilsonInterval(0, 0), { low: 0, high: 1, center: 0.5, half: 0.5 })
  assert.ok(Math.abs(wilsonInterval(10, 10).low - 0.7224672) < 1e-6)
  assert.ok(Math.abs(wilsonInterval(10, 10).high - 1) < 1e-6)
  assert.ok(Math.abs(wilsonInterval(0, 10).high - 0.2775328) < 1e-6)
  const w = wilsonInterval(15, 25)
  assert.ok(w.low > 0.3 && w.low < 0.6 && w.high > 0.6 && w.high < 0.85)
})

test('stats：候选-基线差的新康布区间与两比例检验同向，样本越大越窄', () => {
  const d = newcombeDifference(10, 10, 0, 10)
  assert.equal(d.delta, 1)
  assert.ok(d.low > 0.6 && d.high === 1)
  const p = twoProportionZ(10, 10, 0, 10)
  assert.ok(p.z > 4 && p.pValue < 1e-5)
  const wide = newcombeDifference(6, 10, 3, 10)
  const narrow = newcombeDifference(60, 100, 30, 100)
  assert.ok(narrow.high - narrow.low < wide.high - wide.low)
})

test('stats：McNemar 精确检验只数不一致对；配对 outcomes 按题目 id 对齐', () => {
  assert.equal(mcnemarExact(0, 0), 1)
  assert.equal(mcnemarExact(1, 0), 1)
  assert.ok(mcnemarExact(10, 0) < 0.0021)
  assert.ok(mcnemarExact(10, 0) > 0.0018)
  const paired = pairedOutcomes(
    [{ id: 'a', verdict: 'pass' }, { id: 'b', verdict: 'refusal' }, { id: 'c', verdict: 'pass' }],
    [{ id: 'b', verdict: 'pass' }, { id: 'a', verdict: 'pass' }, { id: 'c', verdict: 'refusal' }],
  )
  assert.equal(paired.total, 3)
  assert.equal(paired.bothPass, 1)
  assert.equal(paired.bothFail, 0)
  assert.equal(paired.candidateOnly, 1)
  assert.equal(paired.baselineOnly, 1)
  assert.equal(paired.discordant, 2)
  assert.equal(paired.deltaPassRate, 0)
  assert.equal(paired.pValue, 1)
})

test('stats：晋级门槛要求样本、实际增益、CI 下界、显著性与尝试次数同时满足', () => {
  const metrics = {
    candidateTotal: 20, baselineTotal: 20, deltaPassRate: 0.5,
    deltaCI95: newcombeDifference(20, 20, 10, 20),
    pValue: twoProportionZ(20, 20, 10, 20).pValue,
    deltaAvgAttempts: 0,
  }
  const pass = promotionGate(metrics)
  assert.equal(pass.promote, true)
  assert.equal(pass.checks.statistical, true)
  assert.equal(promotionGate({ ...metrics, candidateTotal: 19 }).promote, false)
  assert.ok(promotionGate({ ...metrics, candidateTotal: 19 }).reasons.includes('sample<20'))
  assert.equal(promotionGate(metrics, { minN: 10, minDelta: 0.6 }).promote, false)
  assert.equal(promotionGate({ ...metrics, deltaAvgAttempts: 0.6 }).checks.attempts, false)
  const low = promotionGate({ ...metrics, deltaPassRate: 0, deltaCI95: { low: -0.1, high: 0.1 }, pValue: 0.5 })
  assert.equal(low.promote, false)
  assert.ok(low.reasons.includes('deltaCI95 low<=0'))
})
