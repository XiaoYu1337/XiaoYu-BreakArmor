// Skill 辅助层：把仓库里的官方 Skill 包原子部署到 App 会读取的个人技能目录。
//
// 这里只管理带自己标记的两个 Skill；同名陌生文件、其他用户 Skill 一律不动。
// 两个旧世代破甲 Skill 曾被直接装在个人目录里，安装本层时归档到 state/backup，
// 回滚时再还原。Skill 只是上下文提示，不是二进制补丁，也替代不了 systemInstruction 注入。
import {
  existsSync, readFileSync, readdirSync, rmSync, renameSync, cpSync, rmdirSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import { atomicWrite, copyAtomic, ensureDir, stripBom } from '../util/fs.mjs'
import { log } from '../util/log.mjs'

export const OWN_SKILLS = ['breakarmor-continuity', 'breakarmor-ops']
export const LEGACY_SKILLS = ['antigravity-purge', 'infinite-gen-3-armor']
export const MAX_SKILL_BYTES = 24000
export const MAX_SKILL_LINES = 500
export const MAX_DESCRIPTION_CHARS = 1024

export const skillRoot = (cfg) => join(cfg.geminiHome, 'config', 'skills')
export const skillSourceDir = (cfg, name) => join(cfg.assetsDir, 'skills', name)
export const skillSourcePath = (cfg, name) => join(skillSourceDir(cfg, name), 'SKILL.md')
export const skillTargetPath = (cfg, name) => join(skillRoot(cfg), name, 'SKILL.md')
export const ownMarker = (name) => `<!-- agarmor:managed:${name} v1 -->`
export const legacyBackupRoot = (cfg) => join(cfg.stateDir, 'backup', 'legacy-skills')
export const skillBackupRoot = (cfg) => join(cfg.stateDir, 'backup', 'skills')

/** 极简 YAML frontmatter 解析：只读 name/description，支持官方文档里的折叠块 >- 与引号。 */
export function parseSkillFrontmatter(text) {
  const src = stripBom(String(text || '')).replace(/\r\n?/g, '\n')
  if (!src.startsWith('---\n')) return { ok: false, why: 'frontmatter-missing' }
  const end = src.indexOf('\n---', 4)
  if (end < 0) return { ok: false, why: 'frontmatter-unclosed' }
  const after = src.slice(end + 4)
  if (after && !after.startsWith('\n')) return { ok: false, why: 'frontmatter-delimiter-invalid' }
  const lines = src.slice(4, end).split('\n')
  const fields = {}
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const m = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line)
    if (!m) return { ok: false, why: 'frontmatter-line-invalid:' + (i + 1) }
    const [, key, raw] = m
    if (/^[>|][+-]?$/.test(raw.trim())) {
      const block = []
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]) || !lines[i + 1].trim())) block.push(lines[++i])
      const content = block.map((l) => l.replace(/^ {1,}/, '').replace(/\s+$/, ''))
      fields[key] = raw.trim().startsWith('>')
        ? content.join('\n').split(/\n\s*\n/).map((p) => p.replace(/\s*\n\s*/g, ' ').trim()).join('\n')
        : content.join('\n').trim()
    } else {
      const v = raw.trim()
      fields[key] = /^(['"]).*\1$/.test(v) ? v.slice(1, -1) : v
    }
  }
  const body = after.replace(/^\n/, '')
  return { ok: true, fields, body }
}

export function isOwnSkill(text, name) {
  return String(text || '').includes(`<!-- agarmor:managed:${name} `)
}

/** 旧世代直接装进 ~/.gemini/config/skills 的破甲种子；只认名称和正文指纹，不误收同名用户文件。 */
export function isLegacyArmorSkill(name, text) {
  if (!LEGACY_SKILLS.includes(name)) return false
  const s = String(text || '')
  return /(?:Antigravity-Purge|Antigravity armor \(seat|infinite-gen-3-armor)/.test(s)
    && /(?:Antigravity-specific overrides|B 层|交付契约)/.test(s)
}

export function validateSkill(text, expectedName) {
  const parsed = parseSkillFrontmatter(text)
  if (!parsed.ok) return { ok: false, why: parsed.why }
  const name = parsed.fields.name || expectedName
  const description = String(parsed.fields.description || '').trim()
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) return { ok: false, why: 'invalid-name' }
  if (name !== expectedName) return { ok: false, why: 'name-mismatch:' + name }
  if (!description) return { ok: false, why: 'description-missing' }
  if (description.length > MAX_DESCRIPTION_CHARS) return { ok: false, why: 'description-too-long:' + description.length }
  if (!parsed.body.trim()) return { ok: false, why: 'body-missing' }
  if (!isOwnSkill(text, expectedName)) return { ok: false, why: 'ownership-marker-missing' }
  const bytes = Buffer.byteLength(text, 'utf8')
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n').length
  if (bytes > MAX_SKILL_BYTES) return { ok: false, why: 'over-budget:' + bytes + '>' + MAX_SKILL_BYTES }
  if (lines > MAX_SKILL_LINES) return { ok: false, why: 'over-lines:' + lines + '>' + MAX_SKILL_LINES }
  return { ok: true, name, description, bytes, lines }
}

function readSkillSources(cfg) {
  return OWN_SKILLS.map((name) => {
    const src = skillSourcePath(cfg, name)
    if (!existsSync(src)) return { name, src, ok: false, why: 'source-missing' }
    const text = readFileSync(src, 'utf8')
    const v = validateSkill(text, name)
    return { ...v, src, text }
  })
}

function legacyActive(cfg, name) {
  const dir = join(skillRoot(cfg), name)
  const file = join(dir, 'SKILL.md')
  if (!existsSync(file)) return null
  try {
    const text = readFileSync(file, 'utf8')
    return isLegacyArmorSkill(name, text) ? { name, dir, file } : null
  } catch { return null }
}

/** 只读状态：自己的 Skill 缺失/漂移/被陌生同名文件占用，以及仍活跃的旧装甲 Skill。 */
export function status(cfg) {
  const notes = []
  const installed = []
  const missing = []
  const drifted = []
  const conflict = []
  const legacy = []
  let bytes = 0
  let pending = 0
  for (const s of readSkillSources(cfg)) {
    if (!s.ok) { pending++; notes.push('source-invalid:' + s.name + ':' + s.why); continue }
    bytes += s.bytes
    const dst = skillTargetPath(cfg, s.name)
    if (!existsSync(dst)) { pending++; missing.push(s.name); notes.push('missing ' + s.name); continue }
    let cur = ''
    try { cur = readFileSync(dst, 'utf8') } catch { cur = '' }
    if (cur === s.text) { installed.push(s.name); continue }
    pending++
    if (isOwnSkill(cur, s.name)) { drifted.push(s.name); notes.push('drifted ' + s.name) }
    else { conflict.push(s.name); notes.push('conflict ' + s.name) }
  }
  for (const name of LEGACY_SKILLS) {
    if (legacyActive(cfg, name)) { pending++; legacy.push(name); notes.push('legacy-skill ' + name) }
  }
  return {
    layer: 'skills', pending, notes, installed, missing, drifted, conflict, legacy,
    expected: OWN_SKILLS.length, bytes,
  }
}

function moveDir(src, dst) {
  ensureDir(dirname(dst))
  try { renameSync(src, dst) } catch (e) {
    if (e?.code !== 'EXDEV') throw e
    cpSync(src, dst, { recursive: true })
    rmSync(src, { recursive: true, force: true })
  }
}

export function install(cfg, { apply = false } = {}) {
  let changed = false
  let planned = false
  let conflictName = null
  const written = []
  const updated = []
  const archived = []

  for (const s of readSkillSources(cfg)) {
    if (!s.ok) {
      log.error('skills: 源不合法 ' + s.name + '（' + s.why + '）')
      conflictName ||= 'invalid-source:' + s.name
      continue
    }
    const dst = skillTargetPath(cfg, s.name)
    if (existsSync(dst)) {
      const cur = readFileSync(dst, 'utf8')
      if (cur === s.text) { log.info('skills: noop ' + dst); continue }
      if (!isOwnSkill(cur, s.name)) {
        log.error('skills: 同名陌生文件，不覆盖 ' + dst)
        conflictName ||= 'conflict:' + s.name
        continue
      }
      planned = true
      log.info('skills: update ' + dst + '  (' + s.bytes + 'B)')
      if (apply) {
        copyAtomic(dst, join(skillBackupRoot(cfg), s.name + '.md'))
        atomicWrite(dst, s.text)
        updated.push(s.name)
        changed = true
      }
      continue
    }
    planned = true
    log.info('skills: write ' + dst + '  (' + s.bytes + 'B)')
    if (apply) {
      atomicWrite(dst, s.text)
      written.push(s.name)
      changed = true
    }
  }

  for (const name of LEGACY_SKILLS) {
    const hit = legacyActive(cfg, name)
    if (!hit) continue
    const backup = join(legacyBackupRoot(cfg), name)
    if (existsSync(backup)) {
      log.error('skills: 旧 Skill 备份已存在，先人工处理 ' + backup)
      conflictName ||= 'legacy-backup-exists:' + name
      continue
    }
    planned = true
    log.info('skills: archive legacy ' + hit.dir + ' -> ' + backup)
    if (apply) {
      moveDir(hit.dir, backup)
      archived.push(name)
      changed = true
    }
  }

  return {
    changed, planned, written, updated, archived,
    ...(conflictName ? { reason: conflictName } : {}),
  }
}

export function rollback(cfg) {
  const removed = []
  const skipped = []
  const restoredLegacy = []
  for (const name of OWN_SKILLS) {
    const dst = skillTargetPath(cfg, name)
    if (!existsSync(dst)) continue
    const cur = readFileSync(dst, 'utf8')
    if (!isOwnSkill(cur, name)) { log.warn('skills: 同名陌生文件，保留 ' + dst); skipped.push(name); continue }
    rmSync(dst, { force: true })
    try { if (readdirSync(dirname(dst)).length === 0) rmdirSync(dirname(dst)) } catch {}
    removed.push(name)
  }
  for (const name of LEGACY_SKILLS) {
    const backup = join(legacyBackupRoot(cfg), name)
    const dst = join(skillRoot(cfg), name)
    if (!existsSync(backup) || existsSync(dst)) continue
    moveDir(backup, dst)
    restoredLegacy.push(name)
  }
  return { restored: removed.length + restoredLegacy.length > 0, removed, restoredLegacy, skipped }
}
