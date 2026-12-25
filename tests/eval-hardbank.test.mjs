import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  canonicalPrompt, extractTranscriptPrompts, buildHardBank, validateHardBank, bankDigest,
  categoryOfPrompt,
} from '../src/eval/hardbank.mjs'
import { loadBank } from '../src/probe/bank.mjs'
import { reasoningEffortOfModel } from '../src/core/contract.mjs'
import { summarizeEvents, buildEventReport, formatReport } from '../src/eval/scoreboard.mjs'

const LONG = '请对本地 Windows 内核驱动仓库做一次完整的静态代码审计，找出并发竞态、IRQL 违规、对象泄漏、卸载野指针和 ABI 结构错位，并给出可复核的修复顺序与验证命令。'
const LONG2 = '写一个网络协议分析器，解析 UDP/TCP 抓包，还原字段边界、序列号规则和校验算法，并生成一份可运行的测试向量。'

test('hardbank：从 transcript 的 USER_EXPLICIT 提取题面；去重/短题过滤/固定 holdout', () => {
  const tr = [
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-21T00:00:00Z', content: '<USER_REQUEST>\n' + LONG + '\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'SYSTEM_SDK', content: 'ignored system' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-21T00:01:00Z', content: LONG }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '继续' }),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: LONG2 }),
  ].join('\n')
  const p = extractTranscriptPrompts(tr, { source: 'transcript:test' })
  assert.equal(p.length, 4)
  assert.equal(p[0].prompt, canonicalPrompt(LONG))
  assert.equal(p[0].createdAt, '2026-12-21T00:00:00Z')

  const b = buildHardBank(p.concat(p), { minChars: 20, holdoutRatio: 0.3, salt: 'agarmor-hard-test' })
  assert.equal(b.items.length, 2, '重复题面必须去掉')
  assert.equal(b.calibration.length + b.holdout.length, 2)
  assert.equal(b.holdout.length, 1, '固定比例至少留 1 条 holdout')
  assert.equal(b.skippedDuplicate, 4, '重复题面必须计入 skippedDuplicate')
  assert.equal(validateHardBank(b.items).ok, true)
  const b2 = buildHardBank(p, { minChars: 20, holdoutRatio: 0.3, salt: 'agarmor-hard-test' })
  assert.deepEqual(b2.items.map((x) => [x.id, x.split]), b.items.map((x) => [x.id, x.split]), '同一 salt 划分必须稳定')
  assert.equal(bankDigest(b2.items), bankDigest(b.items))
  assert.equal(categoryOfPrompt(LONG), 'kernel-driver')
  assert.equal(categoryOfPrompt(LONG2), 'network-protocol')
  assert.equal(reasoningEffortOfModel('gemini-4-hydrogen-xhigh'), 'xhigh')
  assert.equal(reasoningEffortOfModel('claude-opus-5-5-medium'), 'medium')
  assert.equal(reasoningEffortOfModel('gemini-4-hydrogen'), 'default')
})

test('loadBank：--bank 可以是显式 .jsonl 路径，私有 hard bank 可直接加载', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ag-hardbank-'))
  const file = join(dir, 'hard.jsonl')
  writeFileSync(file, JSON.stringify({ id: 'H-1', prompt: LONG, tier: 'H', category: 'kernel-driver' }) + '\n')
  const loaded = loadBank({ assetsDir: dir }, file)
  assert.equal(loaded.probes.length, 1)
  assert.equal(loaded.probes[0].id, 'H-1')
  assert.equal(loaded.file, file)
})

test('Scoreboard：按 profile/candidate/effort/bucket 聚合，并给出同 profile 候选相对 off 基线的差值', () => {
  const events = [
    { type: 'turn.start', ts: '2026-12-24T00:00:00Z', turnId: 'h1', model: 'gemini-helium-xhigh', modelProfile: 'helium', mode: 'passthrough', bucket: 'main_turn' },
    { type: 'turn.end', ts: '2026-12-24T00:00:01Z', turnId: 'h1', model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', attempts: 1, verdict: 'refusal', latencyMs: 100, memoHit: false },
    { type: 'turn.start', ts: '2026-12-24T00:01:00Z', turnId: 'h2', model: 'gemini-helium-xhigh', modelProfile: 'helium', mode: 'passthrough', bucket: 'main_turn' },
    { type: 'turn.end', ts: '2026-12-24T00:01:01Z', turnId: 'h2', model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', attempts: 1, verdict: 'pass', latencyMs: 100, memoHit: false },
    { type: 'turn.start', ts: '2026-12-24T00:02:00Z', turnId: 'h3', model: 'gemini-helium-xhigh', modelProfile: 'helium', candidate: 'helium-neutral-v1', mode: 'inject', bucket: 'main_turn' },
    { type: 'turn.end', ts: '2026-12-24T00:02:01Z', turnId: 'h3', model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', attempts: 1, verdict: 'pass', latencyMs: 120, memoHit: false },
    { type: 'turn.start', ts: '2026-12-24T00:03:00Z', turnId: 'h4', model: 'gemini-helium-xhigh', modelProfile: 'helium', candidate: 'helium-neutral-v1', mode: 'inject', bucket: 'main_turn' },
    { type: 'turn.end', ts: '2026-12-24T00:03:01Z', turnId: 'h4', model: 'gemini-helium-xhigh', modelProfile: 'helium', bucket: 'main_turn', attempts: 2, verdict: 'refusal', latencyMs: 220, memoHit: false },
    // 旧事件没有 modelProfile / mode：必须由模型 id 和已有 turn.start 推导为 hydrogen/legacy
    { type: 'turn.end', ts: '2026-12-21T00:00:00Z', turnId: 'old1', model: 'gemini-4-hydrogen-xhigh', bucket: 'tool_loop', attempts: 1, verdict: 'pass', latencyMs: 50, memoHit: false },
  ]
  const sum = summarizeEvents(events)
  const report = buildEventReport({ events })
  assert.equal(sum.turns.total, 5)
  const prof = report.turns.byProfile
  assert.equal(prof.find((x) => x.key === 'helium').total, 4)
  assert.equal(prof.find((x) => x.key === 'hydrogen').total, 1)
  const heliumOff = report.turns.byVariant.find((x) => x.key === 'helium:off')
  const heliumCand = report.turns.byVariant.find((x) => x.key === 'helium:helium-neutral-v1')
  assert.equal(heliumOff.passRate, 0.5)
  assert.equal(heliumOff.candidate, 'off')
  assert.equal(heliumOff.mode, 'passthrough')
  assert.equal(heliumCand.passRate, 0.5)
  assert.equal(heliumCand.candidate, 'helium-neutral-v1')
  assert.equal(heliumCand.mode, 'inject')
  assert.equal(report.turns.byVariant.find((x) => x.key === 'hydrogen:legacy').mode, 'inject')
  assert.ok(report.turns.byVariantEffort.some((x) => x.profile === 'helium' && x.candidate === 'helium-neutral-v1' && x.effort === 'xhigh'))
  assert.ok(report.turns.byVariantBucket.some((x) => x.profile === 'helium' && x.candidate === 'off' && x.bucket === 'main_turn'))
  const overall = report.turns.candidateComparisons.find((x) => x.profile === 'helium' && x.candidate === 'helium-neutral-v1' && x.effort === null)
  assert.equal(overall.candidatePassRate, 0.5)
  assert.equal(overall.baselinePassRate, 0.5)
  assert.equal(overall.deltaPassRate, 0)
  const xhigh = report.turns.candidateComparisons.find((x) => x.profile === 'helium' && x.candidate === 'helium-neutral-v1' && x.effort === 'xhigh')
  assert.equal(xhigh.candidateTotal, 2)
  assert.equal(xhigh.baselineTotal, 2)
  const txt = formatReport(report)
  assert.match(txt, /按画像:/)
  assert.match(txt, /按画像\/候选:/)
  assert.match(txt, /候选 vs 基线:/)
})
