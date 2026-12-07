import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { ConflictError, readSnapshotSync, writeSnapshot } from '../shared/rw.ts'
import { isSecretName, maskArgs, maskSecret, maskStringField } from './mcp-mask.ts'

export type McpTransport = 'stdio' | 'http' | 'unknown'
export type McpExposure = 'direct' | 'deferred' | 'codemode'

export interface McpServerView {
  name: string; entry: Record<string, unknown>; maskedFields: string[]; varRefs: string[]
  commandValues: string[]; hiddenChars: string[]; transport: McpTransport; enabled: boolean
  exposure: McpExposure; cwd: string | null; envNames: string[]; headerNames: string[]
}

export interface McpListing { path: string; exists: boolean; revision: string; servers: McpServerView[] }

export const mcpConfigPath = (home: string): string => join(home, 'mcp.json')
const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const HIDDEN_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/
const VAR_REF_RE = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Z_][A-Z0-9_]*(?![A-Za-z0-9_])/

function processValue(
  key: string, value: unknown, prefix: string,
  masked: string[], varRefs: string[], commandValues: string[], hiddenChars: string[],
): unknown {
  const path = prefix ? `${prefix}.${key}` : key
  if (typeof value === 'string') {
    if (HIDDEN_RE.test(value)) hiddenChars.push(path)
    if (value.startsWith('!')) { commandValues.push(path); return value }
    if (VAR_REF_RE.test(value)) varRefs.push(path)
    const next = maskStringField(key, value)
    if (next !== value) masked.push(path)
    return next
  }
  if (Array.isArray(value)) {
    const maskedArgs = key === 'args' && value.every((x) => typeof x === 'string') ? maskArgs(value as string[]) : null
    return value.map((item, i) => {
      const p = `${path}[${i}]`
      if (typeof item !== 'string') return item
      if (HIDDEN_RE.test(item)) hiddenChars.push(p)
      if (item.startsWith('!')) { commandValues.push(p); return item }
      const next = maskedArgs ? maskedArgs[i] : item
      if (next !== item) masked.push(p)
      return next
    })
  }
  if (isRecord(value)) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value)) out[k] = processValue(k, v, path, masked, varRefs, commandValues, hiddenChars)
    return out
  }
  return value
}

export function readMcp(home: string): McpListing {
  const path = mcpConfigPath(home)
  if (!existsSync(path)) return { path, exists: false, revision: '', servers: [] }
  const snap = readSnapshotSync<Record<string, unknown>>(path, (text) => {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) throw new Error('mcp.json 顶层必须是对象')
    return parsed
  })
  const entries = isRecord(snap.data.mcpServers) ? snap.data.mcpServers : snap.data
  const servers: McpServerView[] = []
  for (const [name, raw] of Object.entries(entries)) {
    if (!isRecord(raw)) continue
    const masked: string[] = [], varRefs: string[] = [], commandValues: string[] = [], hiddenChars: string[] = []
    const view: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(raw)) view[k] = processValue(k, v, '', masked, varRefs, commandValues, hiddenChars)
    const exposure = raw.exposure === 'direct' || raw.exposure === 'deferred' || raw.exposure === 'codemode' ? raw.exposure : 'codemode'
    servers.push({
      name, entry: view, maskedFields: masked, varRefs, commandValues, hiddenChars,
      transport: typeof raw.command === 'string' ? 'stdio' : typeof raw.url === 'string' ? 'http' : 'unknown',
      enabled: raw.enabled !== false,
      exposure,
      cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
      envNames: isRecord(raw.env) ? Object.keys(raw.env) : [],
      headerNames: isRecord(raw.headers) ? Object.keys(raw.headers) : [],
    })
  }
  return { path, exists: true, revision: snap.revision, servers: servers.sort((a, b) => a.name.localeCompare(b.name)) }
}

function assertServerName(name: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) throw new ConflictError(`server 名只能包含字母数字与 -_：${name}`)
}

function readRootEntries(path: string): { base: Record<string, unknown>; entries: Record<string, unknown>; wrapped: boolean } {
  if (!existsSync(path)) return { base: {}, entries: {}, wrapped: true }
  const base = readSnapshotSync<Record<string, unknown>>(path, (text) => {
    const parsed = JSON.parse(text) as unknown
    if (!isRecord(parsed)) throw new ConflictError('mcp.json 顶层必须是对象，请先修复文件')
    return parsed
  }).data
  if (base.mcpServers !== undefined) {
    if (!isRecord(base.mcpServers)) throw new ConflictError('mcp.json 的 mcpServers 必须是对象，请先修复文件')
    return { base, entries: base.mcpServers, wrapped: true }
  }
  return Object.keys(base).length === 0 ? { base, entries: {}, wrapped: true } : { base, entries: base, wrapped: false }
}

const assemble = (base: Record<string, unknown>, entries: Record<string, unknown>, wrapped: boolean) =>
  wrapped ? { ...base, mcpServers: entries } : entries

export async function mergeMcp(
  home: string, expectedRevision: string, submitted: Record<string, Record<string, unknown> | null>,
): Promise<string> {
  const path = mcpConfigPath(home)
  const { base, entries: currentRoot, wrapped } = readRootEntries(path)
  const nextRoot: Record<string, unknown> = { ...currentRoot }
  for (const [name, entry] of Object.entries(submitted)) {
    assertServerName(name)
    if (entry === null) { delete nextRoot[name]; continue }
    if (typeof entry !== 'object' || Array.isArray(entry)) throw new ConflictError(`server ${name} 的条目必须是对象`)
    const original = currentRoot[name]
    const resolved = isRecord(original)
      ? resolveMasked(entry, original)
      : maskedPathsOf(entry).length > 0
        ? (() => { throw new ConflictError(`server ${name} 含遮蔽占位符但文件里没有原值，请填写真实值`) })()
        : entry
    if (maskedPathsOf(resolved).length > 0) throw new ConflictError(`server ${name} 含无法还原的遮蔽占位符，请填写真实值`)
    nextRoot[name] = resolved
  }
  await writeSnapshot(path, expectedRevision, () => `${JSON.stringify(assemble(base, nextRoot, wrapped), null, 2)}\n`)
  return readMcp(home).revision
}

export async function patchMcpServer(
  home: string, expectedRevision: string, name: string, patch: { enabled?: boolean; exposure?: McpExposure },
): Promise<string> {
  assertServerName(name)
  const path = mcpConfigPath(home)
  const { base, entries, wrapped } = readRootEntries(path)
  const original = entries[name]
  if (!isRecord(original)) throw new ConflictError(`mcp.json 里没有 server ${name}`)
  const entry = { ...original }
  if (patch.enabled !== undefined) {
    if (patch.enabled) delete entry.enabled
    else entry.enabled = false
  }
  if (patch.exposure !== undefined) {
    if (patch.exposure === 'codemode') delete entry.exposure
    else entry.exposure = patch.exposure
  }
  await writeSnapshot(path, expectedRevision, () => `${JSON.stringify(assemble(base, { ...entries, [name]: entry }, wrapped), null, 2)}\n`)
  return readMcp(home).revision
}

function resolveMasked(submitted: Record<string, unknown>, original: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(submitted)) {
    const orig = original[k]
    if (typeof v === 'string') {
      out[k] = typeof orig === 'string' && v !== orig && maskStringField(k, orig) === v ? orig : v
    } else if (Array.isArray(v)) {
      const origArgs = k === 'args' && Array.isArray(orig) && orig.every((x) => typeof x === 'string') ? (orig as string[]) : null
      const pool = origArgs ? maskArgs(origArgs).map((masked, i) => ({ masked, value: origArgs[i], used: false })) : []
      out[k] = v.map((item) => {
        if (typeof item !== 'string') return item
        const hit = pool.find((c) => !c.used && c.masked === item)
        if (!hit) return item
        hit.used = true
        return hit.value
      })
    } else if (v !== null && typeof v === 'object' && isRecord(orig)) {
      out[k] = resolveMasked(v as Record<string, unknown>, orig)
    } else {
      out[k] = v
    }
  }
  return out
}

function maskedPathsOf(entry: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = []
  for (const [k, v] of Object.entries(entry)) {
    const p = prefix ? `${prefix}.${k}` : k
    if (typeof v === 'string') { if (v.includes('•••')) out.push(p) }
    else if (Array.isArray(v)) {
      v.forEach((item, i) => {
        if (typeof item === 'string' && item.includes('•••')) out.push(`${p}[${i}]`)
        else if (item !== null && typeof item === 'object') out.push(...maskedPathsOf(item as Record<string, unknown>, `${p}[${i}]`))
      })
    } else if (v !== null && typeof v === 'object') out.push(...maskedPathsOf(v as Record<string, unknown>, p))
  }
  return out
}

export { isSecretName, maskSecret }
