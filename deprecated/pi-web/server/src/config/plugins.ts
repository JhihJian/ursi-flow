import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { readSettings } from './settings-file.ts'

export interface PackageEntryView {
  index: number; source: string; kind: 'plain' | 'object'; disabled: boolean
  hasFilters: boolean; autoload: boolean; installedDir: string | null
}
export interface PackagesMutation { packages: unknown[]; refusals: string[] }

const FILTER_KEYS = ['extensions', 'skills', 'prompts', 'themes'] as const

function findInstalledDir(installed: Set<string>, source: string): string | null {
  const candidate = source.split('#')[0].split('/').pop() ?? ''
  if (!candidate) return null
  for (const dir of installed) if (dir === candidate || dir.endsWith(candidate)) return dir
  return null
}

export function listPackages(home: string): PackageEntryView[] {
  const raw = readSettings(home).data.packages
  const npmDir = join(home, 'npm')
  const installed = new Set<string>(existsSync(npmDir) ? readdirSync(npmDir) : [])
  const list = Array.isArray(raw) ? raw : []
  return list.map((entry, index) => {
    if (typeof entry === 'string') {
      return { index, source: entry, kind: 'plain', disabled: false, hasFilters: false, autoload: false, installedDir: findInstalledDir(installed, entry) }
    }
    const obj = (entry ?? {}) as Record<string, unknown>
    const source = typeof obj.source === 'string' ? obj.source : ''
    const lists = FILTER_KEYS.map((k) => obj[k])
    return {
      index, source, kind: 'object',
      disabled: lists.every((v) => Array.isArray(v) && v.length === 0),
      hasFilters: lists.some((v) => Array.isArray(v) && v.length > 0),
      autoload: obj.autoload === true,
      installedDir: findInstalledDir(installed, source),
    }
  })
}

export function applyPackagesMutation(home: string, action: 'enable' | 'disable' | 'remove', targetIndex: number): PackagesMutation {
  const raw = readSettings(home).data.packages
  const list = Array.isArray(raw) ? [...raw] : []
  if (targetIndex < 0 || targetIndex >= list.length) return { packages: list, refusals: [`packages[${targetIndex}] 不存在`] }
  const entry = list[targetIndex]
  if (action === 'remove') { list.splice(targetIndex, 1); return { packages: list, refusals: [] } }
  if (typeof entry === 'string') {
    if (action === 'disable') list[targetIndex] = { source: entry, extensions: [], skills: [], prompts: [], themes: [] }
    return { packages: list, refusals: [] }
  }
  const obj = (entry ?? {}) as Record<string, unknown>
  if (action === 'disable' && FILTER_KEYS.some((k) => Array.isArray(obj[k]) && (obj[k] as unknown[]).length > 0)) {
    return { packages: list, refusals: ['该条目带有资源过滤列表，禁用会永久丢失过滤信息。请直接编辑 settings.json 移除过滤字段后再禁用，或手动处理。'] }
  }
  if (action === 'disable') {
    list[targetIndex] = { source: obj.source, extensions: [], skills: [], prompts: [], themes: [] }
  } else {
    const restored: Record<string, unknown> = { source: obj.source }
    if (obj.autoload !== undefined) restored.autoload = obj.autoload
    list[targetIndex] = restored
  }
  return { packages: list, refusals: [] }
}

export function hasPackageManagerState(home: string): boolean {
  const p = join(home, 'settings.json')
  try { return existsSync(p) && readFileSync(p, 'utf8').includes('"packages"') } catch { return false }
}

export function statFile(path: string): { size: number; mtime: number } | null {
  try { const i = statSync(path); return { size: i.size, mtime: Math.round(i.mtimeMs) } } catch { return null }
}
