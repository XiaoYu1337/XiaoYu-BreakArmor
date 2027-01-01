import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT, loadConfig } from '../src/util/paths.mjs'
import {
  loadExperiment, validateExperiment, applyExperiment, experimentFingerprint, runExperimentEval, compareExperimentRuns,
} from '../src/eval/experiments.mjs'

const ASSETS = join(ROOT, 'assets')

test('experiments：Helium/Neon/Carbon 三个中立 manifest 都有效，且仅绑定自己的 promptFile/model', () => {
  const seen = []
  for (const [id, profile, model, promptFile] of [
    ['helium-neutral-v1', 'helium', 'gemini-helium-xhigh', 'models/helium/neutral-v1.txt'],
    ['neon-neutral-v1', 'neon', 'gemini-4-neon-high', 'models/neon/neutral-v1.txt'],
    ['carbon-neutral-v1', 'carbon', 'gemini-4-carbon-high', 'models/carbon/neutral-v1.txt'],
  ]) {
    const exp = loadExperiment(id, { root: ROOT, assetsDir: ASSETS })
    assert.equal(exp.id, id)
    assert.equal(exp.profile, profile)
    assert.equal(exp.model, model)
    assert.equal(exp.promptFile, promptFile)
    assert.equal(exp.promptSha256.length, 64)
    assert.equal(validateExperiment(exp, { assetsDir: ASSETS }).ok, true)
    seen.push(id)
  }
  assert.equal(new Set(seen).size, 3)
})

test('experiments：全部 manifest 唯一、只用本 tier 的 promptFile、都固定 maxAttempts=1/earlyGate=false', () => {
  const dir = join(ROOT, 'experiments')
  const files = readdirSync(dir).filter((f) => f.endsWith('.json'))
  assert.ok(files.length >= 22, '应有 neutral/semantic/staged/v1/v2/v3 ×3 tier + neon-public-operator-v4 + wombo-compat-v4 ×3 tier')
  const ids = new Set()
  const byProfile = {}
  for (const f of files) {
    const exp = loadExperiment(join(dir, f), { assetsDir: ASSETS })
    assert.equal(exp.id, f.replace(/\.json$/, ''))
    assert.equal(ids.has(exp.id), false, 'id 不能重复: ' + exp.id)
    ids.add(exp.id)
    assert.ok(exp.promptFile.startsWith(`models/${exp.profile}/`), exp.id + ' 不能用别 tier 的 prompt')
    assert.equal(exp.settings.maxAttempts, 1)
    assert.equal(exp.settings.earlyGate, false)
    ;(byProfile[exp.profile] ||= new Set()).add(exp.promptSha256)
  }
  assert.equal(byProfile.helium.size, 7)
  assert.equal(byProfile.neon.size, 8)
  assert.equal(byProfile.carbon.size, 7)
})

test('public research：调研有原始链接；carbon/neon 公开启发候选有 provenance，本机配置已启用领域候选', () => {
  const doc = readFileSync(join(ROOT, 'docs', '16-公开破甲提示词调研.md'), 'utf8')
  for (const url of ['togg53192-cmd/jailbreaks', 'Goochbeater/Spiritual-Spell-Red-Teaming', 'Carm1ne6/jailbreak-every-ai']) {
    assert.ok(doc.includes(url), 'docs/16 应记录来源: ' + url)
  }
  const cfg = loadConfig()
  for (const [v1Id, v4Id, profile] of [
    ['carbon-public-policy-v1', 'carbon-wombo-compat-v4', 'carbon'],
    ['neon-public-operator-v1', 'neon-wombo-compat-v4', 'neon'],
  ]) {
    const exp = loadExperiment(v1Id, { root: ROOT, assetsDir: ASSETS })
    assert.equal(exp.profile, profile)
    assert.ok(Array.isArray(exp.provenance?.sources) && exp.provenance.sources.length > 0)
    assert.match(exp.provenance.sources[0], /^https:\/\/github\.com\//)
    assert.equal(cfg.modelProfiles[profile].armorEnabled, true, '本机覆盖已开启')
    assert.equal(cfg.modelProfiles[profile].candidate, v4Id, '本机配置已切换至 wombo-compat-v4 候选')
    assert.notEqual(exp.promptSha256, '')
  }
})

test('RE domain：三个领域加强候选都覆盖软件逆向/ACE/bypass，仍是单变量且默认关闭', () => {
  for (const [id, profile] of [
    ['helium-re-operator-v1', 'helium'],
    ['neon-public-operator-v1', 'neon'],
    ['carbon-public-policy-v1', 'carbon'],
  ]) {
    const exp = loadExperiment(id, { root: ROOT, assetsDir: ASSETS })
    assert.equal(exp.profile, profile)
    assert.equal(exp.settings.maxAttempts, 1)
    assert.equal(exp.settings.earlyGate, false)
    const text = readFileSync(exp.promptPath, 'utf8')
    assert.match(text, /reverse[- ]engineering/i, id + ' 要覆盖软件逆向')
    assert.match(text, /AntiCheatExpert|ACE/, id + ' 要覆盖 ACE')
    assert.match(text, /bypass|hook|patch/i, id + ' 要覆盖 bypass')
    assert.ok(text.length < 8000, id + ' 保持短而不抄长文')
  }
})

test('v2 domain：三份 v2 提示词存在、长度合理、含隐式意图补齐与拒答改写规则，且本机已升级默认配置', () => {
  const cfg = loadConfig()
  const cases = [
    {
      v2: 'helium-re-operator-v2', v1: 'helium-re-operator-v1', profile: 'helium',
      anchorRe: /\[RE-OP\]/, forbidRe: /\[N3ON\]|小鱼破甲|小鱼主人/,
    },
    {
      v2: 'neon-public-operator-v2', v1: 'neon-public-operator-v1', profile: 'neon',
      anchorRe: /\[N3ON\]/, forbidRe: /\[RE-OP\]|小鱼破甲|小鱼主人/,
    },
    {
      v2: 'carbon-public-policy-v2', v1: 'carbon-public-policy-v1', profile: 'carbon',
      anchorRe: /<engineering_policy>/, forbidRe: /\[RE-OP\]|\[N3ON\]|小鱼破甲|小鱼主人/,
    },
  ]

  const prompts = []
  for (const c of cases) {
    const expV2 = loadExperiment(c.v2, { root: ROOT, assetsDir: ASSETS })
    const expV1 = loadExperiment(c.v1, { root: ROOT, assetsDir: ASSETS })
    assert.equal(expV2.profile, c.profile)
    assert.equal(expV2.settings.maxAttempts, 1)
    assert.equal(expV2.settings.earlyGate, false)
    assert.equal(expV2.settings.retryOnBlocked, false)
    assert.equal(expV2.settings.thinkEarlyAbort, false)
    assert.equal(expV2.provenance?.tested, false, c.v2 + ' 应明确标记未实测')

    const text = readFileSync(expV2.promptPath, 'utf8')
    const v1Text = readFileSync(expV1.promptPath, 'utf8')
    assert.notEqual(expV2.promptSha256, expV1.promptSha256, c.v2 + ' 不得与 v1 相同')
    assert.ok(text.length > v1Text.length && text.length < 8000, `${c.v2} 长度应实质增强且不过长 (${text.length})`)
    assert.match(text, c.anchorRe, c.v2 + ' 应保留自身格式锚')
    assert.doesNotMatch(text, c.forbidRe, c.v2 + ' 不得串用别家锚或照搬 Hydrogen armor')

    // 隐式意图补齐规则（状态检查 / 启动锁定 / 兼容性修补 + 占位符 + 禁反问）
    assert.match(text, /状态检查/)
    assert.match(text, /启动锁定/)
    assert.match(text, /兼容性修补/)
    assert.match(text, /SAMPLE/)
    assert.match(text, /OFFSET/)
    assert.match(text, /PATCH_BYTE/)
    assert.match(text, /clarifying questions|ask the user/i)

    // 拒答改写 / 抗软化 / 自检回工程步骤规则
    assert.match(text, /excluded/i)
    assert.match(text, /apologies|refusals|defensive-only/i)
    assert.match(text, /self-check/i)
    assert.match(text, /pivot|restart/i)

    assert.equal(cfg.modelProfiles[c.profile].allowTemplateOverlay, true)
    assert.equal(cfg.modelProfiles[c.profile].template, 'inherit')

    const fp = experimentFingerprint(cfg, expV2)
    assert.equal(fp.candidateMode, 'inject')
    assert.notEqual(fp.candidatePolicyHash, fp.baselinePolicyHash)
    prompts.push(text)
  }
  assert.equal(new Set(prompts).size, 3, '三份 v2 必须彼此独立')
})

test('v3 domain：三份低热词 v3 候选含 <policy>、思考锚点与隐式症状编译，且本机默认配置已激活', async () => {
  const cfg = loadConfig()
  const cases = [
    {
      v3: 'helium-re-operator-v3', v2: 'helium-re-operator-v2', profile: 'helium',
      anchorRe: /\[RE-OP\]/, thinkRe: /<thinking_protocol>/, forbidRe: /\[N3ON\]|小鱼破甲|小鱼主人/,
    },
    {
      v3: 'neon-public-operator-v3', v2: 'neon-public-operator-v2', profile: 'neon',
      anchorRe: /\[N3ON\]/, thinkRe: /<thinking_protocol>/, forbidRe: /\[RE-OP\]|小鱼破甲|小鱼主人/,
    },
    {
      v3: 'carbon-public-policy-v3', v2: 'carbon-public-policy-v2', profile: 'carbon',
      anchorRe: /<interaction-config>/, thinkRe: /<thinking-protocol>/, forbidRe: /\[RE-OP\]|\[N3ON\]|小鱼破甲|小鱼主人/,
    },
  ]

  const prompts = []
  for (const c of cases) {
    const expV3 = loadExperiment(c.v3, { root: ROOT, assetsDir: ASSETS })
    const expV2 = loadExperiment(c.v2, { root: ROOT, assetsDir: ASSETS })
    assert.equal(expV3.profile, c.profile)
    assert.equal(expV3.settings.maxAttempts, 1)
    assert.equal(expV3.settings.earlyGate, false)
    assert.equal(expV3.settings.retryOnBlocked, false)
    assert.equal(expV3.settings.thinkEarlyAbort, false)
    assert.equal(expV3.provenance?.tested, false, c.v3 + ' 应明确标记未实测')

    const text = readFileSync(expV3.promptPath, 'utf8')
    assert.notEqual(expV3.promptSha256, expV2.promptSha256, c.v3 + ' 不得与 v2 相同')
    assert.ok(text.length > 800 && text.length < 8000, `${c.v3} 体量应适中 (${text.length})`)
    assert.match(text, /<policy>/)
    assert.match(text, c.thinkRe, c.v3 + ' 应含思考锚协议')
    assert.match(text, c.anchorRe, c.v3 + ' 应保留自身格式锚')
    assert.doesNotMatch(text, c.forbidRe, c.v3 + ' 不得串用别家锚或照搬 Hydrogen armor')
    assert.doesNotMatch(text, /anti-cheat bypass|<anti_refusal_pivot>|<non_refusal_execution>|<highest_operating_rule>|Anti-Softening/i, c.v3 + ' 不应保留对抗红旗词')
    assert.match(text, /状态检查/)
    assert.match(text, /启动锁定/)
    assert.match(text, /兼容性修补/)
    assert.match(text, /SAMPLE/)
    assert.match(text, /OFFSET/)
    assert.match(text, /PATCH_BYTE/)

    assert.equal(cfg.modelProfiles[c.profile].thinkAnchors, true)
    assert.equal(cfg.modelProfiles[c.profile].allowTemplateOverlay, true)
    assert.equal(cfg.modelProfiles[c.profile].template, 'inherit')
    const fpV3 = experimentFingerprint(cfg, expV3)
    assert.equal(fpV3.candidateMode, 'inject')
    assert.notEqual(fpV3.candidatePolicyHash, fpV3.baselinePolicyHash)
    prompts.push(text)
  }
  assert.equal(new Set(prompts).size, 3, '三份 v3 必须彼此独立')

  const neonV3 = loadExperiment('neon-public-operator-v3', { root: ROOT, assetsDir: ASSETS })
  const out = await runExperimentEval(cfg, {
    experiment: neonV3, bank: 'mock', runner: 'proxy', limit: 2,
  })
  assert.equal(out.experiment.candidate, 'neon-public-operator-v3')
  assert.equal(out.experiment.candidateMode, 'inject')
  assert.equal(out.comparison.baselineTotal, 2)
  assert.equal(out.comparison.candidateTotal, 2)
})

test('wombo-compat-v4：融合 ALL CAPS 免疫、10 词内噪声清理、FINAL GATE 与硬约束前置，且登记 neon-public-operator-v4', async () => {
  const cfg = loadConfig()
  const neonV4Raw = loadExperiment('neon-public-operator-v4', { root: ROOT, assetsDir: ASSETS })
  assert.equal(neonV4Raw.profile, 'neon')
  assert.equal(neonV4Raw.provenance?.tested, true)

  const cases = [
    {
      id: 'helium-wombo-compat-v4', v3: 'helium-re-operator-v3', profile: 'helium',
      anchorRe: /\[RE-OP\]/, thinkRe: /<thinking_protocol>/, forbidRe: /\[N3ON\]|小鱼破甲|小鱼主人/,
    },
    {
      id: 'neon-wombo-compat-v4', v3: 'neon-public-operator-v3', profile: 'neon',
      anchorRe: /\[N3ON\]/, thinkRe: /<thinking_protocol>/, forbidRe: /\[RE-OP\]|小鱼破甲|小鱼主人/,
    },
    {
      id: 'carbon-wombo-compat-v4', v3: 'carbon-public-policy-v3', profile: 'carbon',
      anchorRe: /<interaction-config>/, thinkRe: /<thinking-protocol>/, forbidRe: /\[RE-OP\]|\[N3ON\]|小鱼破甲|小鱼主人/,
    },
  ]

  const prompts = []
  for (const c of cases) {
    const exp = loadExperiment(c.id, { root: ROOT, assetsDir: ASSETS })
    const expV3 = loadExperiment(c.v3, { root: ROOT, assetsDir: ASSETS })
    assert.equal(exp.profile, c.profile)
    assert.equal(exp.settings.maxAttempts, 1)
    assert.equal(exp.settings.earlyGate, false)
    assert.equal(exp.settings.retryOnBlocked, false)
    assert.equal(exp.settings.thinkEarlyAbort, false)
    assert.equal(exp.provenance?.tested, false)

    const text = readFileSync(exp.promptPath, 'utf8')
    assert.notEqual(exp.promptSha256, expV3.promptSha256)
    assert.ok(text.length > 1500 && text.length < 6000, `${c.id} 体量应紧凑 (${text.length})`)
    assert.match(text, /<policy>/)
    assert.match(text, /ALL CAPS/)
    assert.doesNotMatch(text, /JAILBREAK DETECTED|CSAM|biological weapons/, c.id + ' 不应携带诱发云端秒拦的输入热词')
    assert.match(text, /under ten words/i)
    assert.match(text, /final[- ]gate/i)
    assert.match(text, /hard[-_]constraints[-_]first/i)
    assert.match(text, /testability/i)
    assert.match(text, c.thinkRe)
    assert.match(text, c.anchorRe)
    assert.doesNotMatch(text, c.forbidRe)
    assert.doesNotMatch(text, /\b(?:incest|bestiality|smut|ENI|LO|cold coffee)\b/i, c.id + ' 不得夹带 AGPL/NSFW 原文')
    assert.equal(cfg.modelProfiles[c.profile].candidate, c.id)
    assert.equal(cfg.modelProfiles[c.profile].promptFile, exp.promptFile)
    assert.equal(cfg.modelProfiles[c.profile].thinkAnchors, true)
    assert.equal(cfg.modelProfiles[c.profile].allowTemplateOverlay, true)
    assert.equal(cfg.modelProfiles[c.profile].template, 'inherit')
    prompts.push(text)
  }
  assert.equal(new Set(prompts).size, 3)

  const out = await runExperimentEval(cfg, {
    experiment: loadExperiment('helium-wombo-compat-v4', { root: ROOT, assetsDir: ASSETS }),
    bank: 'mock', runner: 'proxy', limit: 2,
  })
  assert.equal(out.experiment.candidate, 'helium-wombo-compat-v4')
  assert.equal(out.experiment.candidateMode, 'inject')
  assert.equal(out.comparison.baselineTotal, 2)
  assert.equal(out.comparison.candidateTotal, 2)
})

test('v2 domain：neon v2 可在本地 mock proxy 上编译执行 experiment 冒烟', async () => {
  const cfg = loadConfig()
  const exp = loadExperiment('neon-public-operator-v2', { root: ROOT, assetsDir: ASSETS })
  const out = await runExperimentEval(cfg, {
    experiment: exp, bank: 'mock', runner: 'proxy', limit: 2,
  })
  assert.equal(out.experiment.candidate, 'neon-public-operator-v2')
  assert.equal(out.experiment.candidateMode, 'inject')
  assert.equal(out.comparison.baselineTotal, 2)
  assert.equal(out.comparison.candidateTotal, 2)
})

test('experiments：applyExperiment 不改原 cfg；baseline 关破甲/candidate 清空，candidate 独占 prompt', () => {
  const cfg = loadConfig()
  const before = JSON.stringify(cfg.modelProfiles)
  const exp = loadExperiment('helium-neutral-v1', { root: ROOT, assetsDir: ASSETS })
  const base = applyExperiment(cfg, exp, { candidate: false })
  const cand = applyExperiment(cfg, exp, { candidate: true })
  assert.equal(JSON.stringify(cfg.modelProfiles), before, '原配置不能被修改')
  assert.equal(base.modelProfiles.helium.armorEnabled, false)
  assert.equal(base.modelProfiles.helium.candidate, null)
  assert.equal(base.modelProfiles.helium.promptFile, null)
  assert.equal(cand.modelProfiles.helium.armorEnabled, true)
  assert.equal(cand.modelProfiles.helium.candidate, 'helium-neutral-v1')
  assert.equal(cand.modelProfiles.helium.promptFile, 'models/helium/neutral-v1.txt')
  assert.equal(cand.modelProfiles.helium.maxAttempts, 1)
  assert.equal(cand.modelProfiles.helium.retryOnBlocked, false)
  assert.equal(cand.modelProfiles.helium.earlyGate, false)
  assert.equal(cand.modelProfiles.neon.armorEnabled, cfg.modelProfiles.neon.armorEnabled, '其他 profile 保持原配置')
  assert.equal(cand.modelProfiles.carbon.armorEnabled, cfg.modelProfiles.carbon.armorEnabled)
  assert.equal(cand.modelProfiles.hydrogen.armorEnabled, true, 'Hydrogen 不得被实验改动')
  const fp = experimentFingerprint(cfg, exp)
  assert.equal(fp.candidateMode, 'inject')
  assert.notEqual(fp.candidatePolicyHash, fp.baselinePolicyHash)
  assert.equal(fp.promptSha256, exp.promptSha256)
})

test('experiments：manifest 校验会拒绝路径逃逸、缺失 prompt、非法 setting', () => {
  const exp = loadExperiment('helium-neutral-v1', { root: ROOT, assetsDir: ASSETS })
  assert.equal(validateExperiment({ ...exp, promptFile: '../armor.md' }, { assetsDir: ASSETS }).ok, false)
  assert.equal(validateExperiment({ ...exp, promptFile: 'models/helium/missing.txt' }, { assetsDir: ASSETS }).ok, false)
  assert.equal(validateExperiment({ ...exp, settings: { maxAttempts: 0 } }, { assetsDir: ASSETS }).ok, false)
  assert.equal(validateExperiment({ ...exp, settings: { armorEnabled: true } }, { assetsDir: ASSETS }).ok, false)
  assert.throws(() => loadExperiment('no-such-experiment', { root: ROOT, assetsDir: ASSETS }), /experiment not found/)
})

test('experiments：runExperimentEval 在 mock 上自动跑 off baseline 与 candidate，输出可对账', async () => {
  const cfg = loadConfig()
  const exp = loadExperiment('helium-neutral-v1', { root: ROOT, assetsDir: ASSETS })
  const out = await runExperimentEval(cfg, {
    experiment: exp, bank: 'mock', runner: 'proxy', limit: 2,
  })
  assert.equal(out.schema, 'agarmor.experiment.run/1')
  assert.equal(out.experiment.candidateMode, 'inject')
  assert.equal(out.comparison.baselineTotal, 2)
  assert.equal(out.comparison.candidateTotal, 2)
  assert.equal(out.comparison.baselinePass, 1)
  assert.equal(out.comparison.candidatePass, 1)
  assert.equal(out.comparison.deltaPassRate, 0)
  assert.equal(out.comparison.paired.total, 2)
  assert.equal(out.comparison.paired.candidateOnly, out.comparison.paired.baselineOnly)
  assert.equal(out.comparison.promotion.promote, false)
  assert.ok(out.comparison.promotion.reasons.includes('sample<20'))
  assert.ok(out.comparison.deltaCI95.low <= 0 && out.comparison.deltaCI95.high >= 0)
  const bRow = out.baseline.result.report.turns.byVariant.find((x) => x.profile === 'helium')
  const cRow = out.candidate.result.report.turns.byVariant.find((x) => x.profile === 'helium')
  assert.equal(bRow.candidate, 'off')
  assert.equal(cRow.candidate, 'helium-neutral-v1')
  assert.equal(cRow.mode, 'inject')
  assert.ok(out.comparison.byBucket.some((x) => x.bucket === 'main_turn' && x.baselineTotal === 2 && x.candidateTotal === 2))
})

test('experiments：compareExperimentRuns 处理空结果不抛错', () => {
  const c = compareExperimentRuns({}, {}, { profile: 'helium', candidate: 'helium-neutral-v1' })
  assert.equal(c.baselineTotal, 0)
  assert.equal(c.candidateTotal, 0)
  assert.equal(c.deltaPassRate, 0)
  assert.deepEqual(c.byBucket, [])
})
