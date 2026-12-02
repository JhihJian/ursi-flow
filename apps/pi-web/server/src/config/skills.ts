import { readdir, readFile } from 'node:fs/promises'
import { isAbsolute, join, relative } from 'node:path'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { ConflictError, writeSnapshot } from '../shared/rw.ts'

export interface SkillInfo {
  relDir: string; name: string; description: string; disableModelInvocation: boolean
  filePath: string; revision: string; bytes: number
}
export interface SkillsListing { skills: SkillInfo[]; warnings: string[] }
export interface SkillFrontmatterEntry { key: string; value: string }
export interface SkillContent {
  relDir: string; filePath: string; raw: string; frontmatter: SkillFrontmatterEntry[]
  body: string; bytes: number; revision: string
}

const FM_RE = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/
const revOf = (p: string) => { const s = statSync(p); return `${Math.round(s.mtimeMs)}.${s.size}` }

function rootKeyLine(fm: string, key: string): number {
  return fm.split(/\r?\n/).findIndex((line) => /^([A-Za-z][A-Za-z0-9_-]*):/.exec(line)?.[1] === key)
}

export function readDisableModelInvocation(path: string): boolean {
  const m = FM_RE.exec(readFileSync(path, 'utf8'))
  if (!m) return false
  const idx = rootKeyLine(m[1], 'disable-model-invocation')
  if (idx < 0) return false
  const line = m[1].split(/\r?\n/)[idx]
  return line.slice(line.indexOf(':') + 1).trim().toLowerCase() === 'true'
}

export function toggleDisableModelInvocation(text: string, disabled: boolean): string {
  const m = FM_RE.exec(text)
  if (!m) throw new Error('SKILL.md 缺少 frontmatter，无法记录开关')
  const lines = m[1].split(/\r?\n/)
  const idx = rootKeyLine(m[1], 'disable-model-invocation')
  const cur = idx >= 0 && lines[idx].slice(lines[idx].indexOf(':') + 1).trim().toLowerCase() === 'true'
  if (disabled) {
    if (cur) return text
    if (idx >= 0) lines[idx] = 'disable-model-invocation: true'
    else lines.push('disable-model-invocation: true')
  } else {
    if (idx < 0 || !cur) return text
    lines.splice(idx, 1)
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  return `---${eol}${lines.join(eol)}${eol}---${eol}${text.slice(m[0].length)}`
}

async function walkSkillDirs(root: string, rel: string, out: string[]): Promise<void> {
  const dir = join(root, rel)
  let entries: string[]
  try { entries = await readdir(dir) } catch { return }
  for (const e of entries) {
    if (e.startsWith('.')) continue
    const relPath = rel ? `${rel}/${e}` : e, full = join(dir, e)
    try { if (!statSync(full).isDirectory()) continue } catch { continue }
    if (existsSync(join(full, 'SKILL.md'))) out.push(relPath)
    else await walkSkillDirs(root, relPath, out)
  }
}

function skillFilePath(home: string, relDir: string): string {
  if (!relDir || isAbsolute(relDir) || relDir.split(/[\\/]/).some((p) => !p || p === '..')) throw new ConflictError('relDir 越界')
  const root = join(home, 'skills'), full = join(root, relDir, 'SKILL.md'), rel = relative(root, full)
  if (rel.startsWith('..') || isAbsolute(rel)) throw new ConflictError('relDir 越界')
  return full
}

export async function toggleSkill(home: string, relDir: string, disabled: boolean): Promise<boolean> {
  const path = skillFilePath(home, relDir)
  const text = await readFile(path, 'utf8')
  const next = toggleDisableModelInvocation(text, disabled)
  if (next !== text) await writeSnapshot(path, undefined, () => next)
  return readDisableModelInvocation(path)
}

export async function readSkillContent(home: string, relDir: string): Promise<SkillContent> {
  const full = skillFilePath(home, relDir)
  const text = await readFile(full, 'utf8')
  const m = FM_RE.exec(text)
  const frontmatter: SkillFrontmatterEntry[] = []
  if (m) {
    for (const line of m[1].split(/\r?\n/)) {
      const rm = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line)
      if (rm) frontmatter.push({ key: rm[1], value: rm[2].trim() })
      else if (frontmatter.length > 0 && /^\s+\S/.test(line)) frontmatter[frontmatter.length - 1].value += `\n${line.trim()}`
    }
  }
  return {
    relDir, filePath: join('skills', relDir, 'SKILL.md'), raw: text, frontmatter,
    body: m ? text.slice(m[0].length) : text, bytes: Buffer.byteLength(text), revision: revOf(full),
  }
}

export async function listSkills(home: string): Promise<SkillsListing> {
  const root = join(home, 'skills'), relDirs: string[] = []
  await walkSkillDirs(root, '', relDirs)
  const skills: SkillInfo[] = []
  for (const relDir of relDirs) {
    const filePath = join(root, relDir, 'SKILL.md')
    try {
      const text = await readFile(filePath, 'utf8')
      const fm = FM_RE.exec(text)?.[1] ?? ''
      const scalar = (k: string) => {
        for (const l of fm.split(/\r?\n/)) {
          const km = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(l)
          if (km?.[1] === k) return km[2].replace(/^["']|["']$/g, '').trim()
        }
        return ''
      }
      skills.push({
        relDir, name: scalar('name') || relDir.split('/').pop() || relDir,
        description: scalar('description'), disableModelInvocation: readDisableModelInvocation(filePath),
        filePath: join('skills', relDir, 'SKILL.md'), revision: revOf(filePath), bytes: Buffer.byteLength(text),
      })
    } catch { /* 跳过损坏项 */ }
  }
  return { skills: skills.sort((a, b) => a.name.localeCompare(b.name)), warnings: [] }
}
