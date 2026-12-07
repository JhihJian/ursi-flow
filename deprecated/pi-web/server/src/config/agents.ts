import { join } from 'node:path'
import { readdirSync, readFileSync, statSync, existsSync, mkdirSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { ConflictError, readSnapshotSync, writeSnapshot, type FileSnapshot } from '../shared/rw.ts'
import {
  blockValue, renderBlock, renderRawBlock, splitFrontmatter,
  stringList, stringValue, type FrontmatterBlock,
} from '../shared/frontmatter.ts'

export type AgentCodemode = 'off' | 'inherit' | 'on'
export type AgentMcp = 'off' | 'on'
export type AgentPromptMode = 'append' | 'replace'
export type AgentIsolation = 'worktree' | 'off'

export interface AgentProfileFields {
  displayName: string | null
  model: string | null
  thinking: string | null
  tools: string[] | null
  loadSkills: boolean
  loadExtensions: boolean
  codemode: AgentCodemode
  mcp: AgentMcp
  enabled: boolean
  inheritContext: boolean
  runInBackground: boolean
  promptMode: AgentPromptMode
  maxTurns: number | null
  color: string | null
  isolation: AgentIsolation | null
  persistSession: boolean | null
  skillsAlias: string[] | null
  extensionsAlias: string[] | null
}

export interface AgentProfile {
  file: string
  name: string
  description: string
  fields: AgentProfileFields
  presentKeys: string[]
  extraKeys: string[]
  preamble: string[]
  rawBlocks: Record<string, FrontmatterBlock>
  unparsedKeys: string[]
  body: string
  revision: string
  bytes: number
}

export interface AgentsSettings {
  builtInEnabled: boolean
  disabledBuiltIns: string[]
  maxConcurrent: number
  path: string
  exists: boolean
  revision: string
}

const MANAGED_KEYS = new Set([
  'name', 'description', 'display_name', 'tools', 'load_skills', 'load_extensions',
  'codemode', 'mcp', 'enabled', 'inherit_context', 'run_in_background', 'prompt_mode',
  'model', 'thinking', 'max_turns', 'color', 'isolation', 'persist_session',
])

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const DEFAULT_TOOL_LIST = ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls']

export const agentsDir = (home: string): string => join(home, 'agents')
export const agentsSettingsPath = (home: string): string => join(agentsDir(home), 'settings.json')
const revOf = (path: string) => { const s = statSync(path); return `${Math.round(s.mtimeMs)}.${s.size}` }

export function listAgentProfiles(home: string): AgentProfile[] {
  const dir = agentsDir(home)
  if (!existsSync(dir)) return []
  let files: string[] = []
  try { files = readdirSync(dir).filter((e) => e.endsWith('.md') && statSync(join(dir, e)).isFile()) } catch { return [] }
  const profiles: AgentProfile[] = []
  for (const entry of files) {
    try { profiles.push(parseProfile(entry, readFileSync(join(dir, entry), 'utf8'), join(dir, entry))) } catch { /* 跳过损坏文件 */ }
  }
  return profiles.sort((a, b) => a.name.localeCompare(b.name))
}

export function readAgentProfile(home: string, file: string): AgentProfile {
  const full = join(agentsDir(home), file)
  return parseProfile(file, readFileSync(full, 'utf8'), full)
}

function resourceSwitch(value: unknown, fallback: boolean): boolean {
  if (typeof value === 'string' && ['none', 'false'].includes(value.trim().toLowerCase())) return false
  if (typeof value === 'boolean') return value
  return Array.isArray(value) || typeof value === 'string' ? true : fallback
}

function nameList(value: unknown): string[] | null {
  if (typeof value === 'string' && ['true', 'false', 'none', 'all'].includes(value.trim().toLowerCase())) return null
  if (Array.isArray(value) || typeof value === 'string') {
    const names = stringList(value)
    return names.length > 0 ? names : null
  }
  return null
}

function parseTools(value: unknown): string[] | null {
  if (value === undefined) return null
  const names = stringList(value)
  if (names.includes('none')) return []
  if (names.includes('all') || names.includes('*')) return [...DEFAULT_TOOL_LIST]
  return names
}

const VALIDATORS: Record<string, (v: unknown) => boolean> = {
  thinking: (v) => (THINKING_LEVELS as readonly string[]).includes(String(v)),
  max_turns: (v) => typeof v === 'number' && v > 0,
  isolation: (v) => v === 'worktree' || v === 'off',
  persist_session: (v) => typeof v === 'boolean',
  codemode: (v) => v === 'on' || v === 'off' || v === 'inherit' || v === true,
  mcp: (v) => v === 'on' || v === 'off' || v === true,
  prompt_mode: (v) => v === 'append' || v === 'replace',
}

function parseProfile(fileName: string, text: string, fullPath: string): AgentProfile {
  const { blocks, preamble, body } = splitFrontmatter(text)
  const byKey = new Map(blocks.map((b) => [b.key, b]))
  const presentKeys: string[] = []
  const extraKeys: string[] = []
  const rawBlocks: Record<string, FrontmatterBlock> = {}
  const unparsedKeys: string[] = []
  for (const block of blocks) {
    if (!MANAGED_KEYS.has(block.key)) { extraKeys.push(...renderRawBlock(block)); continue }
    presentKeys.push(block.key)
    rawBlocks[block.key] = block
    const v = blockValue(block)
    if (v !== undefined && VALIDATORS[block.key] && !VALIDATORS[block.key](v)) unparsedKeys.push(block.key)
  }

  const val = (k: string): unknown => { const b = byKey.get(k); return b ? blockValue(b) : undefined }
  const str = (k: string): string | null => stringValue(byKey.get(k))
  const skillsAlias = nameList(val('skills'))
  const extensionsAlias = nameList(val('extensions'))
  const codemodeRaw = val('codemode')
  const mcpRaw = val('mcp')
  const thinking = str('thinking')
  const maxTurnsRaw = val('max_turns')
  const isolation = str('isolation')

  return {
    file: fileName,
    name: str('name') ?? fileName.replace(/\.md$/, ''),
    description: str('description') ?? '',
    fields: {
      displayName: str('display_name'),
      model: str('model'),
      thinking: thinking && (THINKING_LEVELS as readonly string[]).includes(thinking) ? thinking : null,
      tools: parseTools(val('tools')),
      loadSkills: resourceSwitch(byKey.has('load_skills') ? val('load_skills') : skillsAlias ?? undefined, false),
      loadExtensions: resourceSwitch(byKey.has('load_extensions') ? val('load_extensions') : extensionsAlias ?? undefined, false),
      codemode: codemodeRaw === 'on' || codemodeRaw === true ? 'on' : codemodeRaw === 'inherit' ? 'inherit' : 'off',
      mcp: mcpRaw === 'on' || mcpRaw === true ? 'on' : 'off',
      enabled: val('enabled') !== false,
      inheritContext: val('inherit_context') === true,
      runInBackground: val('run_in_background') === true,
      promptMode: val('prompt_mode') === 'replace' ? 'replace' : 'append',
      maxTurns: typeof maxTurnsRaw === 'number' && maxTurnsRaw > 0 ? Math.floor(maxTurnsRaw) : null,
      color: str('color'),
      isolation: isolation === 'worktree' || isolation === 'off' ? isolation : null,
      persistSession: typeof val('persist_session') === 'boolean' ? (val('persist_session') as boolean) : null,
      skillsAlias,
      extensionsAlias,
    },
    presentKeys, extraKeys, preamble, rawBlocks, unparsedKeys, body,
    revision: revOf(fullPath),
    bytes: Buffer.byteLength(text),
  }
}

export interface AgentProfileInput {
  name: string; description: string; fields: AgentProfileFields
  presentKeys: readonly string[]; extraKeys: readonly string[]; body: string
}

function assertChoice<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    throw new ConflictError(`${label} 只能是：${allowed.join(' / ')}`)
  }
  return value as T
}

export function renderProfile(profile: AgentProfileInput, current?: AgentProfile): string {
  const name = profile.name.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) throw new ConflictError('name 只能包含字母数字与 ._-，且以字母数字开头')
  const f = profile.fields
  const present = new Set(current?.presentKeys ?? profile.presentKeys)
  const lines: string[] = current ? [...current.preamble] : []

  const raw = (k: string, fk: keyof AgentProfileFields): string[] | null => {
    const b = current?.rawBlocks[k]
    if (!current || !b) return null
    return JSON.stringify(f[fk]) === JSON.stringify(current.fields[fk]) ? renderRawBlock(b) : null
  }
  const write = (k: string, fk: keyof AgentProfileFields, v: string | number | boolean | readonly string[], isDef: boolean) => {
    const u = raw(k, fk)
    if (u) { lines.push(...u); return }
    if (!present.has(k) && isDef) return
    lines.push(renderBlock(k, v))
  }
  const writeOpt = (k: string, fk: keyof AgentProfileFields, v: string | number | boolean | readonly string[] | null) => {
    const u = raw(k, fk)
    if (u) { lines.push(...u); return }
    if (v === null) return
    lines.push(renderBlock(k, Array.isArray(v) && v.length === 0 && fk === 'tools' ? ['none'] : v))
  }

  lines.push(renderBlock('name', name), renderBlock('description', profile.description.trim()))
  writeOpt('display_name', 'displayName', f.displayName && f.displayName !== name ? f.displayName : null)
  writeOpt('model', 'model', f.model)
  writeOpt('thinking', 'thinking', f.thinking ? assertChoice(f.thinking, THINKING_LEVELS, 'thinking') : null)
  writeOpt('max_turns', 'maxTurns', f.maxTurns !== null && f.maxTurns > 0 ? Math.floor(f.maxTurns) : null)
  writeOpt('tools', 'tools', f.tools)
  write('load_skills', 'loadSkills', f.loadSkills, !f.loadSkills)
  write('load_extensions', 'loadExtensions', f.loadExtensions, !f.loadExtensions)
  write('codemode', 'codemode', assertChoice(f.codemode, ['off', 'inherit', 'on'], 'codemode'), f.codemode === 'off')
  write('mcp', 'mcp', assertChoice(f.mcp, ['off', 'on'], 'mcp'), f.mcp === 'off')
  write('enabled', 'enabled', f.enabled, f.enabled)
  write('inherit_context', 'inheritContext', f.inheritContext, !f.inheritContext)
  write('run_in_background', 'runInBackground', f.runInBackground, !f.runInBackground)
  write('prompt_mode', 'promptMode', assertChoice(f.promptMode, ['append', 'replace'], 'prompt_mode'), f.promptMode === 'append')
  writeOpt('color', 'color', f.color)
  writeOpt('isolation', 'isolation', f.isolation ? assertChoice(f.isolation, ['worktree', 'off'], 'isolation') : null)
  writeOpt('persist_session', 'persistSession', f.persistSession)

  lines.push(...validateExtraKeys(profile.extraKeys))
  const body = profile.body.replace(/^\n+/, '')
  return `---\n${lines.join('\n')}\n---\n\n${body}${body.endsWith('\n') ? '' : '\n'}`
}

function validateExtraKeys(extraKeys: readonly string[]): string[] {
  const out: string[] = []
  let hasRoot = false
  for (const line of extraKeys) {
    if (!line.trim()) continue
    const root = /^([A-Za-z][A-Za-z0-9_-]*):/.exec(line)
    if (root) {
      if (MANAGED_KEYS.has(root[1])) throw new ConflictError(`受管 key ${root[1]} 请用表单编辑，不要写进“其它 frontmatter key”`)
      hasRoot = true
      out.push(line)
      continue
    }
    if (!hasRoot || !/^\s/.test(line)) throw new ConflictError(`无法识别的 frontmatter 行：${line.trim()}（需要 key: value 或缩进续行）`)
    out.push(line)
  }
  return out
}

const assertProfileFile = (file: string) => {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file)) throw new ConflictError('profile 文件名只能是字母数字与 ._-')
}

export async function saveAgentProfile(
  home: string, file: string, expectedRevision: string | undefined, content: string,
): Promise<string> {
  assertProfileFile(file)
  const dir = agentsDir(home)
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  const path = join(dir, file)
  await writeSnapshot(path, existsSync(path) ? expectedRevision : undefined, () => content)
  return revOf(path)
}

export async function deleteAgentProfile(home: string, file: string): Promise<void> {
  assertProfileFile(file)
  await unlink(join(agentsDir(home), file))
}

export function readAgentsSettings(home: string): AgentsSettings {
  const path = agentsSettingsPath(home)
  if (!existsSync(path)) return { builtInEnabled: true, disabledBuiltIns: [], maxConcurrent: 10, path, exists: false, revision: '' }
  const snap = readSnapshotSync<Record<string, unknown>>(path, (text) => (JSON.parse(text) as Record<string, unknown>) ?? {})
  const data = snap.data
  return {
    builtInEnabled: data.builtInEnabled === undefined ? true : data.builtInEnabled === true,
    disabledBuiltIns: Array.isArray(data.disabledBuiltIns) ? data.disabledBuiltIns.filter((v): v is string => typeof v === 'string') : [],
    maxConcurrent: typeof data.maxConcurrent === 'number' && data.maxConcurrent > 0 ? Math.floor(data.maxConcurrent) : 10,
    path, exists: true, revision: snap.revision,
  }
}

export async function writeAgentsSettings(
  home: string, _expectedRevision: string, settings: Omit<AgentsSettings, 'path' | 'exists' | 'revision'>,
): Promise<string> {
  const path = agentsSettingsPath(home)
  const text = `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`
  await writeSnapshot(path, undefined, () => text)
  return revOf(path)
}

export type { FileSnapshot }
