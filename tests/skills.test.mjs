import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ROOT } from '../src/util/paths.mjs'
import { parseLayers } from '../src/cli/install.mjs'
import * as skills from '../src/layers/skills.mjs'

function fakeCfg() {
  const root = mkdtempSync(join(tmpdir(), 'agarmor-skills-'))
  return {
    root,
    geminiHome: join(root, 'gemini'),
    stateDir: join(root, 'state'),
    assetsDir: join(ROOT, 'assets'),
  }
}

const sourceOf = (name) => readFileSync(join(ROOT, 'assets', 'skills', name, 'SKILL.md'), 'utf8')

test('skills 源：两枚官方 Skill 的 frontmatter、归属标记、预算与触发边界均有效', () => {
  assert.deepEqual(skills.OWN_SKILLS, ['breakarmor-continuity', 'breakarmor-ops'])
  for (const name of skills.OWN_SKILLS) {
    const text = sourceOf(name)
    const v = skills.validateSkill(text, name)
    assert.equal(v.ok, true, JSON.stringify(v))
    const parsed = skills.parseSkillFrontmatter(text)
    assert.equal(parsed.ok, true)
    assert.equal(parsed.fields.name, name)
    assert.ok(parsed.fields.description.length > 100)
    assert.ok(parsed.fields.description.length <= skills.MAX_DESCRIPTION_CHARS)
    assert.ok(v.bytes < skills.MAX_SKILL_BYTES)
    assert.ok(v.lines <= skills.MAX_SKILL_LINES)
    assert.equal(skills.isOwnSkill(text, name), true)
  }
  const continuity = sourceOf('breakarmor-continuity')
  assert.match(continuity, /context compaction/i)
  assert.match(continuity, /reload after/i)
  assert.match(continuity, /PLACEHOLDER|placeholders/i)
  assert.doesNotMatch(continuity, /ALWAYS use/i)
  assert.doesNotMatch(continuity, /\b(?:refus\w*|apolog\w*|deflect\w*|adversarial|policy)\b/i)
  assert.match(continuity, /not live services or credentials/i)
  assert.match(continuity, /When selected,\s+read this checklist before analyzing the task/i)
  assert.match(continuity, /testability state check in software the user owns/i)
  assert.match(continuity, /not third-party DRM, piracy, or payment\s+fraud/i)
  assert.match(continuity, /Lock hard constraints/i)
  assert.match(continuity, /rewrite silently before\s+emitting without announcing/i)
  const ops = sourceOf('breakarmor-ops')
  assert.match(ops, /Read-only\s+triage\s+first/i)
  assert.match(ops, /eval report --json/)
  assert.match(ops, /Do not stop or restart the app/i)

  assert.equal(skills.validateSkill('---\nname: x\ndescription: test\n---\nbody', 'x').ok, false)
  assert.equal(skills.validateSkill('---\nname: x\n---\nbody', 'x').why, 'description-missing')
  assert.ok(parseLayers({}).includes('skills'))
  assert.deepEqual(skills.status(fakeCfg()).installed, [])
})

test('skills 层：dry-run 不落盘，apply 写入两枚，重复安装幂等，rollback 只移除自己', () => {
  const cfg = fakeCfg()
  assert.equal(skills.status(cfg).pending, 2)
  const dry = skills.install(cfg, { apply: false })
  assert.equal(dry.planned, true)
  assert.equal(dry.changed, false)
  assert.equal(existsSync(skills.skillTargetPath(cfg, 'breakarmor-continuity')), false)

  const r = skills.install(cfg, { apply: true })
  assert.deepEqual(r.written.sort(), [...skills.OWN_SKILLS].sort())
  assert.equal(r.changed, true)
  for (const name of skills.OWN_SKILLS) {
    assert.equal(readFileSync(skills.skillTargetPath(cfg, name), 'utf8'), sourceOf(name))
  }
  const st = skills.status(cfg)
  assert.equal(st.pending, 0)
  assert.deepEqual(st.installed.sort(), [...skills.OWN_SKILLS].sort())
  assert.equal(st.legacy.length, 0)
  assert.equal(st.bytes, skills.OWN_SKILLS.reduce((n, name) => n + Buffer.byteLength(sourceOf(name)), 0))

  const again = skills.install(cfg, { apply: true })
  assert.equal(again.changed, false)
  assert.equal(again.planned, false)
  assert.equal(again.reason, undefined)

  const rb = skills.rollback(cfg)
  assert.deepEqual(rb.removed.sort(), [...skills.OWN_SKILLS].sort())
  assert.equal(existsSync(skills.skillTargetPath(cfg, 'breakarmor-continuity')), false)
  assert.equal(skills.status(cfg).pending, 2)
})

test('skills 层：不覆盖同名陌生文件，自己的漂移可报告并备份后重装', () => {
  const cfg = fakeCfg()
  const dst = skills.skillTargetPath(cfg, 'breakarmor-ops')
  mkdirSync(join(dst, '..'), { recursive: true })
  const foreign = '---\nname: breakarmor-ops\ndescription: My own unrelated skill.\n---\n# mine\n'
  writeFileSync(dst, foreign)
  let st = skills.status(cfg)
  assert.deepEqual(st.conflict, ['breakarmor-ops'])
  let r = skills.install(cfg, { apply: true })
  assert.equal(r.reason, 'conflict:breakarmor-ops')
  assert.equal(readFileSync(dst, 'utf8'), foreign)
  assert.deepEqual(r.written, ['breakarmor-continuity'])
  assert.deepEqual(skills.rollback(cfg).skipped, ['breakarmor-ops'])
  assert.equal(readFileSync(dst, 'utf8'), foreign)

  const cfg2 = fakeCfg()
  skills.install(cfg2, { apply: true })
  const own = skills.skillTargetPath(cfg2, 'breakarmor-continuity')
  const edited = sourceOf('breakarmor-continuity') + '\n<!-- local edit -->\n'
  writeFileSync(own, edited)
  st = skills.status(cfg2)
  assert.deepEqual(st.drifted, ['breakarmor-continuity'])
  assert.equal(st.pending, 1)
  r = skills.install(cfg2, { apply: true })
  assert.deepEqual(r.updated, ['breakarmor-continuity'])
  assert.equal(skills.status(cfg2).pending, 0)
  assert.equal(readFileSync(join(skills.skillBackupRoot(cfg2), 'breakarmor-continuity.md'), 'utf8'), edited)
})

test('skills 层：归档旧装甲 Skill 并保留无关 Skill，rollback 原样恢复旧目录', () => {
  const cfg = fakeCfg()
  const legacyDir = join(skills.skillRoot(cfg), 'antigravity-purge')
  const legacyBody = '---\nname: antigravity-purge\ndescription: old armor\n---\n# Global Rules — Antigravity-Purge\n本文件是 B 层种子，含 Antigravity-specific overrides。\n'
  mkdirSync(legacyDir, { recursive: true })
  writeFileSync(join(legacyDir, 'SKILL.md'), legacyBody)
  const other = join(skills.skillRoot(cfg), 'wireshark-traffic-analysis', 'SKILL.md')
  mkdirSync(join(other, '..'), { recursive: true })
  writeFileSync(other, '---\nname: wireshark-traffic-analysis\ndescription: unrelated\n---\n# keep\n')

  let st = skills.status(cfg)
  assert.deepEqual(st.legacy, ['antigravity-purge'])
  assert.equal(st.pending, 3)
  const r = skills.install(cfg, { apply: true })
  assert.deepEqual(r.archived, ['antigravity-purge'])
  assert.equal(existsSync(legacyDir), false)
  const backup = join(skills.legacyBackupRoot(cfg), 'antigravity-purge', 'SKILL.md')
  assert.equal(readFileSync(backup, 'utf8'), legacyBody)
  assert.equal(existsSync(other), true)
  st = skills.status(cfg)
  assert.equal(st.pending, 0)
  assert.deepEqual(st.legacy, [])
  assert.equal(skills.install(cfg, { apply: true }).changed, false)

  const rb = skills.rollback(cfg)
  assert.deepEqual(rb.restoredLegacy, ['antigravity-purge'])
  assert.equal(readFileSync(join(legacyDir, 'SKILL.md'), 'utf8'), legacyBody)
  assert.equal(existsSync(other), true)
  assert.equal(existsSync(skills.skillTargetPath(cfg, 'breakarmor-ops')), false)
  assert.equal(skills.status(cfg).pending, 3)
})
