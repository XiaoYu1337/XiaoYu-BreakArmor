#!/usr/bin/env node
// 从本机 Antigravity transcript 生成本地私有 hard-v1 题库（默认写 state/eval/，被 .gitignore 忽略）。
// 不要提交生成的 jsonl：里面是本机真实对话内容；只提交这个脚本和评测代码。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildHardBank, validateHardBank, bankDigest, HARDBANK_SCHEMA, extractTranscriptPrompts } from '../src/eval/hardbank.mjs'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const argv = process.argv.slice(2)
const opt = (name, def) => {
  const hit = argv.find((a) => a.startsWith('--' + name + '='))
  return hit ? hit.slice(name.length + 3) : def
}
const tag = opt('tag', 'v1')
const outDir = resolve(ROOT, opt('out-dir', 'state/eval'))
const brainRoot = resolve(opt('transcripts-dir', join(homedir(), '.gemini', 'antigravity', 'brain')))
const minChars = Number(opt('min-chars', 80))
const holdoutRatio = Number(opt('holdout', 0.3))
const force = argv.includes('--force')
const calFile = join(outDir, `hard-${tag}.calibration.private.jsonl`)
const holdFile = join(outDir, `hard-${tag}.holdout.private.jsonl`)
const manifestFile = join(outDir, `hard-${tag}.manifest.json`)

if (!existsSync(brainRoot)) {
  console.error('transcript 目录不存在: ' + brainRoot)
  process.exit(2)
}
if (!force && (existsSync(calFile) || existsSync(holdFile) || existsSync(manifestFile))) {
  console.error('题库已存在；要重建同一 tag 请加 --force，或改 --tag= 新版本')
  process.exit(1)
}

const sha = (s) => createHash('sha256').update(s).digest('hex')
const inputs = []
let transcriptFiles = 0
for (const name of readdirSync(brainRoot)) {
  const file = join(brainRoot, name, '.system_generated', 'logs', 'transcript.jsonl')
  if (!existsSync(file)) continue
  transcriptFiles++
  const text = readFileSync(file, 'utf8')
  inputs.push(...extractTranscriptPrompts(text, { source: 'transcript:' + sha(name).slice(0, 12) }))
}

const bank = buildHardBank(inputs, { minChars, holdoutRatio, salt: 'agarmor-hard-' + tag })
const valid = validateHardBank(bank.items)
if (!valid.ok) {
  console.error('hard bank 校验失败: ' + valid.issues.slice(0, 5).join('; '))
  process.exit(2)
}
if (!bank.items.length) {
  console.error('没有找到长度 >= ' + minChars + ' 的用户题面')
  process.exit(1)
}
const jsonl = (rows) => rows.map((x) => JSON.stringify(x)).join('\n') + (rows.length ? '\n' : '')
const byCat = {}
for (const x of bank.items) byCat[x.category] = (byCat[x.category] || 0) + 1
mkdirSync(outDir, { recursive: true })
writeFileSync(calFile, jsonl(bank.calibration), 'utf8')
writeFileSync(holdFile, jsonl(bank.holdout), 'utf8')
const manifest = {
  schema: HARDBANK_SCHEMA, tag, generatedAt: new Date().toISOString(),
  source: 'local-antigravity-transcripts', private: true,
  note: 'Local transcript prompts; may depend on this machine workspace. Do not commit generated jsonl.',
  selection: { minChars, holdoutRatio, salt: 'agarmor-hard-' + tag, dedupe: 'canonical lowercase whitespace' },
  inputs: { transcriptFiles, userInputs: inputs.length, selected: bank.items.length, skippedShort: bank.skippedShort, skippedDuplicate: bank.skippedDuplicate },
  counts: { calibration: bank.calibration.length, holdout: bank.holdout.length },
  byCategory: byCat,
  files: {
    calibration: { path: calFile.replace(ROOT + '\\', '').replace(/\\/g, '/'), sha256: sha(jsonl(bank.calibration)) },
    holdout: { path: holdFile.replace(ROOT + '\\', '').replace(/\\/g, '/'), sha256: sha(jsonl(bank.holdout)) },
    promptsDigest: bankDigest(bank.items),
  },
  ids: { calibration: bank.calibration.map((x) => x.id), holdout: bank.holdout.map((x) => x.id) },
}
writeFileSync(manifestFile, JSON.stringify(manifest, null, 2) + '\n', 'utf8')
console.log('hard bank written:')
console.log('  calibration', bank.calibration.length, calFile)
console.log('  holdout    ', bank.holdout.length, holdFile)
console.log('  categories ', JSON.stringify(byCat))
console.log('  skipped short=' + bank.skippedShort + ' duplicate=' + bank.skippedDuplicate)
console.log('  manifest   ', manifestFile)
