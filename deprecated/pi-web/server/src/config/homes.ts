import { createHash } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { HomeError, looksLikePiHome, resolveRequestedHome } from '../shared/pi-home.ts'
import { statePaths } from '../state.ts'

export type HomeSource = 'default' | 'env' | 'manual'
export interface HomeEntry { id: string; name: string; path: string; description?: string }
export interface HomeSummary {
  id: string; name: string; description?: string; path: string; listed: boolean; valid: boolean
  sources: HomeSource[]; skills: number; agents: number; mcpServers: number; packages: number
  hasModels: boolean; hasAuth: boolean; error?: string
}

export const defaultStateFile = (): string => statePaths().homes
export const homeIdOf = (path: string): string => createHash('sha256').update(path).digest('hex').slice(0, 16)

const isDir = (p: string): boolean => { try { return statSync(p).isDirectory() } catch { return false } }
const readJson = (p: string): Record<string, unknown> | null => {
  try { return JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown> } catch { return null }
}

function countSkills(dir: string): number {
  let total = 0
  const walk = (abs: string, depth: number): void => {
    let entries: string[]
    try { entries = readdirSync(abs) } catch { return }
    for (const name of entries) {
      const next = join(abs, name)
      if (!isDir(next)) continue
      if (existsSync(join(next, 'SKILL.md'))) total += 1
      else if (depth < 3) walk(next, depth + 1)
    }
  }
  walk(dir, 0)
  return total
}

const countAgents = (dir: string): number => {
  try { return readdirSync(dir).filter((n) => n.endsWith('.md')).length } catch { return 0 }
}

export function displayLabel(path: string): string {
  const home = homedir()
  if (path === join(home, '.pi', 'agent')) return '~/.pi/agent'
  if (path.startsWith(`${home}/`)) return `~/${path.slice(home.length + 1)}`
  const parent = dirname(path)
  if (basename(parent) === '.pi') {
    const owner = basename(dirname(parent))
    if (owner) return `${owner}/.pi/agent`
  }
  return path
}

function summarise(path: string, base: { id: string; name: string; description?: string; listed: boolean; sources: HomeSource[] }): HomeSummary {
  const empty: HomeSummary = {
    ...base, path, valid: false, skills: 0, agents: 0, mcpServers: 0, packages: 0, hasModels: false, hasAuth: false,
  }
  try {
    if (!statSync(path).isDirectory()) return { ...empty, error: '不是目录' }
    readdirSync(path)
  } catch { return { ...empty, error: '目录不可访问' } }
  const mcp = readJson(join(path, 'mcp.json'))
  const settings = readJson(join(path, 'settings.json'))
  return {
    ...base, path,
    valid: existsSync(join(path, 'settings.json')),
    skills: countSkills(join(path, 'skills')),
    agents: countAgents(join(path, 'agents')),
    mcpServers: mcp ? Object.keys((mcp.mcpServers ?? mcp) as Record<string, unknown>).length : 0,
    packages: Array.isArray(settings?.packages) ? settings.packages.length : 0,
    hasModels: existsSync(join(path, 'models.json')),
    hasAuth: existsSync(join(path, 'auth.json')),
  }
}

function discoveredPaths(): Array<{ path: string; source: HomeSource }> {
  const home = homedir()
  const out: Array<{ path: string; source: HomeSource }> = [{ path: join(home, '.pi', 'agent'), source: 'default' }]
  const env = process.env.PI_CODING_AGENT_DIR?.trim()
  if (env) out.push({ path: env.startsWith('~') ? join(home, env.slice(1)) : env, source: 'env' })
  return out
}

function normalisePath(raw: string): string {
  const home = homedir(), t = raw.trim()
  const expanded = t === '~' ? home : t.startsWith('~/') ? join(home, t.slice(1)) : t
  return expanded.replace(/\/+$/, '') || '/'
}

export class HomeRegistry {
  private readonly stateFile: string | null
  private readonly entries = new Map<string, HomeEntry>()
  private persistChain: Promise<void> = Promise.resolve()

  constructor(stateFile: string | null = defaultStateFile()) {
    this.stateFile = stateFile
    this.load()
  }

  private load(): void {
    if (!this.stateFile) return
    let raw: string
    try { raw = readFileSync(this.stateFile, 'utf8') }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { this.seedFromDiscovery(); return }
      throw err
    }
    let parsed: unknown
    try { parsed = JSON.parse(raw) }
    catch (err) { throw new Error(`pi home 状态文件不是合法 JSON：${this.stateFile}（${err instanceof Error ? err.message : String(err)}）`) }
    if (!Array.isArray(parsed)) throw new Error(`pi home 状态文件应为数组：${this.stateFile}`)
    const seen = new Set<string>()
    for (const item of parsed) {
      const entry = parseEntry(item, this.stateFile)
      if (seen.has(entry.id)) throw new Error(`pi home 状态文件 id 重复：${entry.id}`)
      seen.add(entry.id)
      this.entries.set(entry.id, entry)
    }
  }

  private seedFromDiscovery(): void {
    for (const { path } of discoveredPaths()) {
      if (!isDir(path)) continue
      const id = homeIdOf(path)
      if (!this.entries.has(id)) this.entries.set(id, { id, name: displayLabel(path), path })
    }
    void this.persist()
  }

  private persist(): Promise<void> {
    const stateFile = this.stateFile
    if (!stateFile) return Promise.resolve()
    const snapshot = [...this.entries.values()]
    const write = this.persistChain.then(() => {
      mkdirSync(dirname(stateFile), { recursive: true })
      const temp = join(dirname(stateFile), `.${basename(stateFile)}.tmp-${process.pid}`)
      writeFileSync(temp, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      renameSync(temp, stateFile)
    })
    this.persistChain = write.catch(() => {})
    return write
  }

  list(): HomeSummary[] {
    const out: HomeSummary[] = [], seen = new Set<string>()
    const defPath = join(homedir(), '.pi', 'agent')
    const envPath = process.env.PI_CODING_AGENT_DIR?.trim()
    for (const e of this.entries.values()) {
      seen.add(e.path)
      const source: HomeSource = e.path === defPath ? 'default' : envPath && normalisePath(envPath) === e.path ? 'env' : 'manual'
      out.push(summarise(e.path, { id: e.id, name: e.name, description: e.description, listed: true, sources: [source] }))
    }
    for (const { path, source } of discoveredPaths()) {
      if (seen.has(path) || !isDir(path)) continue
      seen.add(path)
      out.push(summarise(path, { id: homeIdOf(path), name: displayLabel(path), listed: false, sources: [source] }))
    }
    const rank = (h: HomeSummary) => (h.sources.includes('default') ? 0 : h.sources.includes('env') ? 1 : h.listed ? 2 : 3)
    return out.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
  }

  get(id: string): HomeEntry | null { return this.entries.get(id) ?? null }

  private assertNameAvailable(name: string, selfId: string | null): void {
    const wanted = name.toLowerCase()
    for (const e of this.entries.values()) {
      if (e.id !== selfId && e.name.toLowerCase() === wanted) throw new HomeError(`名称已被占用：${e.name}（${e.path}）`, 409, 'name_taken')
    }
  }

  findByName(name: string): HomeEntry | null {
    const w = name.trim()
    if (!w) return null
    const list = [...this.entries.values()]
    return list.find((e) => e.name === w) ?? list.find((e) => e.name.toLowerCase() === w.toLowerCase()) ?? null
  }

  async add(input: { mode: 'adopt' | 'init' | 'clone'; path: string; name?: string; from?: string; includeAuth?: boolean }): Promise<HomeSummary> {
    if (!input.path?.trim()) throw new HomeError('路径不能为空', 400, 'invalid_request')
    const target = normalisePath(input.path)
    if (!target.startsWith('/')) throw new HomeError('路径必须是绝对路径', 400, 'invalid_home')
    if (input.mode === 'adopt') return this.register(await resolveRequestedHome(target), input.name)
    if (input.mode !== 'init' && input.mode !== 'clone') throw new HomeError(`未知的新增模式：${String(input.mode)}`, 400, 'invalid_request')

    const parent = dirname(target)
    if (!isDir(parent)) throw new HomeError(`上级目录不存在：${parent}`, 400, 'parent_not_found')
    if (existsSync(target)) {
      if (!statSync(target).isDirectory()) throw new HomeError(`路径已存在且不是目录：${target}`, 400, 'invalid_home')
      if (readdirSync(target).length > 0) throw new HomeError(`目录非空，无法${input.mode === 'init' ? '初始化' : '复制'}：${target}`, 409, 'not_empty')
    }
    if (input.mode === 'clone') {
      if (!input.from) throw new HomeError('复制需要指定来源 pi home', 400, 'invalid_request')
      const from = await resolveRequestedHome(input.from)
      mkdirSync(target, { mode: 0o700 })
      cloneHome(from, target, input.includeAuth === true)
    } else {
      mkdirSync(target, { mode: 0o700 })
      initialiseHome(target)
    }
    return this.register(await resolveRequestedHome(target), input.name)
  }

  private async register(realPath: string, name?: string): Promise<HomeSummary> {
    const id = homeIdOf(realPath)
    for (const e of this.entries.values()) {
      if (e.path === realPath) throw new HomeError(`目录已在清单中：${e.name}`, 409, 'exists')
    }
    const resolvedName = name?.trim() || basename(realPath) || realPath
    this.assertNameAvailable(resolvedName, null)
    this.entries.set(id, { id, name: resolvedName, path: realPath })
    await this.persist()
    return this.list().find((h) => h.id === id)!
  }

  async update(id: string, patch: { name?: string; description?: string }): Promise<HomeSummary> {
    const entry = this.entries.get(id)
    if (!entry) throw new HomeError(`pi home 不在清单中：${id}`, 404, 'home_not_found')
    const hasName = typeof patch.name === 'string', hasDesc = typeof patch.description === 'string'
    if (!hasName && !hasDesc) throw new HomeError('name 与 description 至少提供一项', 400, 'invalid_request')
    const next: HomeEntry = { ...entry }
    if (hasName) {
      const name = patch.name!.trim()
      if (!name) throw new HomeError('name 不能为空', 400, 'invalid_request')
      if (name.length > 120) throw new HomeError('name 超过 120 字符', 400, 'invalid_request')
      this.assertNameAvailable(name, id)
      next.name = name
    }
    if (hasDesc) {
      const desc = patch.description!.trim()
      if (desc.length > 500) throw new HomeError('description 超过 500 字符', 400, 'invalid_request')
      next.description = desc || undefined
    }
    this.entries.set(id, next)
    await this.persist()
    return this.list().find((h) => h.id === id)!
  }

  async remove(id: string): Promise<void> {
    if (!this.entries.has(id)) throw new HomeError(`pi home 不在清单中：${id}`, 404, 'home_not_found')
    this.entries.delete(id)
    await this.persist()
  }
}

function parseEntry(item: unknown, stateFile: string): HomeEntry {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`状态文件条目必须是对象：${stateFile}`)
  const raw = item as Record<string, unknown>
  if (typeof raw.path !== 'string' || !raw.path.startsWith('/')) throw new Error(`状态文件条目 path 必须是绝对路径：${stateFile}`)
  return {
    id: typeof raw.id === 'string' && raw.id ? raw.id : homeIdOf(raw.path),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : basename(raw.path),
    path: raw.path,
    description: typeof raw.description === 'string' ? raw.description : undefined,
  }
}

export function initialiseHome(root: string): void {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const settings = join(root, 'settings.json')
  if (!existsSync(settings)) writeFileSync(settings, '{}\n', { encoding: 'utf8', mode: 0o600 })
  for (const dir of ['skills', 'agents']) mkdirSync(join(root, dir), { recursive: true, mode: 0o700 })
}

export interface CloneReport { files: string[]; dirs: string[]; skipped: Array<{ name: string; reason: string }> }

export function cloneHome(from: string, target: string, includeAuth = false): CloneReport {
  const report: CloneReport = { files: [], dirs: [], skipped: [] }
  for (const name of ['settings.json', 'models.json', 'mcp.json']) {
    const src = join(from, name)
    if (existsSync(src)) { cpSync(src, join(target, name), { preserveTimestamps: true }); report.files.push(name) }
  }
  for (const name of ['skills', 'agents', 'prompts', 'themes']) {
    const src = join(from, name)
    if (isDir(src)) { cpSync(src, join(target, name), { recursive: true, preserveTimestamps: true }); report.dirs.push(name) }
  }
  if (existsSync(join(from, 'auth.json'))) {
    if (includeAuth) {
      const dst = join(target, 'auth.json')
      cpSync(join(from, 'auth.json'), dst, { preserveTimestamps: true })
      chmodSync(dst, 0o600)
      report.files.push('auth.json')
    } else report.skipped.push({ name: 'auth.json', reason: '凭据属于账号身份，默认不复制' })
  }
  for (const name of ['sessions', 'logs', 'npm', 'bin']) {
    if (existsSync(join(from, name))) report.skipped.push({ name, reason: '运行态或已安装依赖，与来源绑定' })
  }
  const settings = join(target, 'settings.json')
  if (!existsSync(settings)) writeFileSync(settings, '{}\n', { encoding: 'utf8', mode: 0o600 })
  return report
}

export const isPiHome = (path: string): boolean => looksLikePiHome(path)
