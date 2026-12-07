import { join } from 'node:path'
import { existsSync, readFileSync } from 'node:fs'
import { ConflictError, readSnapshotSync, writeSnapshot } from '../shared/rw.ts'
import { parseJsonc } from '../shared/jsonc.ts'
import { HomeError } from '../shared/pi-home.ts'
import type { RuntimeCatalog, RuntimeModel } from './models-runtime.ts'
import { checkProviderEntry } from './models-check.ts'

export interface ProviderView {
  name: string; baseUrl: string; apiKeyMasked: string | null; hasApiKey: boolean
  modelCount: number; entry: Record<string, unknown>
}
export interface ModelsListing {
  path: string; exists: boolean; revision: string; providers: ProviderView[]; hadComments: boolean
}

export const modelsConfigPath = (home: string): string => join(home, 'models.json')
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const asObj = (v: unknown): Record<string, unknown> => (isObj(v) ? v : {})
const maskSecret = (v: string) => `•••${v.length > 8 ? `（末4位 ${v.slice(-4)}）` : ''}`
const validProviderName = (name: string) => /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(name)

export function readModels(home: string): ModelsListing {
  const path = modelsConfigPath(home)
  if (!existsSync(path)) return { path, exists: false, revision: '', providers: [], hadComments: false }
  let hadComments = false
  const snap = readSnapshotSync<Record<string, unknown>>(path, (text) => {
    hadComments = /(^|[^:"'])\/\/|\/\*/.test(text.slice(text.charCodeAt(0) === 0xfeff ? 1 : 0))
    const parsed = parseJsonc<unknown>(text)
    if (!isObj(parsed)) throw new Error('models.json 顶层必须是对象')
    return parsed
  })
  const providers: ProviderView[] = []
  for (const [name, raw] of Object.entries(asObj(snap.data.providers))) {
    if (!isObj(raw)) continue
    const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey : null
    const models = raw.models
    providers.push({
      name,
      baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
      hasApiKey: Boolean(apiKey),
      apiKeyMasked: apiKey ? maskSecret(apiKey) : null,
      modelCount: Array.isArray(models) ? models.length : isObj(models) ? Object.keys(models).length : 0,
      entry: { ...raw, ...(apiKey ? { apiKey: maskSecret(apiKey) } : {}) },
    })
  }
  return { path, exists: true, revision: snap.revision, providers: providers.sort((a, b) => a.name.localeCompare(b.name)), hadComments }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  const ka = Object.keys(a), kb = Object.keys(b)
  return ka.length === kb.length && ka.every((k) => deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

function resolveMaskedApiKey(submitted: Record<string, unknown>, original: Record<string, unknown>): Record<string, unknown> {
  const out = { ...submitted }
  if (typeof out.apiKey === 'string' && out.apiKey.startsWith('•••') && typeof original.apiKey === 'string' && maskSecret(original.apiKey) === out.apiKey) {
    out.apiKey = original.apiKey
  }
  return out
}

export async function mergeModels(
  home: string, expectedRevision: string, entries: Record<string, Record<string, unknown> | null>,
): Promise<string> {
  const path = modelsConfigPath(home)
  let base: Record<string, unknown> = {}
  if (existsSync(path)) {
    try { base = readSnapshotSync<Record<string, unknown>>(path, parseJsonc).data }
    catch { throw new ConflictError('models.json 无法解析，请先修复文件再保存') }
  }
  const currentRoot = asObj(base.providers)
  const nextRoot: Record<string, unknown> = { ...currentRoot }
  for (const [name, entry] of Object.entries(entries)) {
    if (!validProviderName(name)) throw new ConflictError(`provider 名只能包含字母数字与 .-_：${name}`)
    if (entry === null) { delete nextRoot[name]; continue }
    const original = isObj(currentRoot[name]) ? currentRoot[name] as Record<string, unknown> : undefined
    const resolved = original ? resolveMaskedApiKey(entry, original) : entry
    if (!original && typeof entry.apiKey === 'string' && entry.apiKey.startsWith('•••')) {
      throw new ConflictError(`provider ${name} 含遮蔽占位符但文件里没有原值，请填写真实 key`)
    }
    checkProviderEntry(name, resolved)
    nextRoot[name] = original && deepEqual(resolved, original) ? currentRoot[name] : resolved
  }
  await writeSnapshot(path, expectedRevision, () => `${JSON.stringify({ ...base, providers: nextRoot }, null, 2)}\n`)
  return readModels(home).revision
}

export function realProviderEntry(home: string, provider: string, submitted: Record<string, unknown>): Record<string, unknown> {
  const path = modelsConfigPath(home)
  if (!existsSync(path)) return submitted
  try {
    const original = asObj(readSnapshotSync<Record<string, unknown>>(path, parseJsonc).data.providers)[provider]
    if (!isObj(original)) return submitted
    const norm = (v: unknown) => (typeof v === 'string' ? v.trim().replace(/\/+$/, '') : '')
    const subUrl = norm(submitted.baseUrl)
    if (subUrl !== '' && subUrl !== norm(original.baseUrl)) {
      const out = { ...submitted }
      if (typeof out.apiKey === 'string' && out.apiKey.startsWith('•••')) delete out.apiKey
      return out
    }
    return resolveMaskedApiKey(submitted, original)
  } catch { return submitted }
}

export const OVERRIDABLE_FIELDS = ['contextWindow', 'maxTokens', 'reasoning', 'input'] as const
export type OverridableField = (typeof OVERRIDABLE_FIELDS)[number]
export type ModelOverrides = Record<string, Record<string, unknown>>
const overridesKey = (provider: string, modelId: string) => `${provider}/${modelId}`.toLowerCase()

export function readModelOverrides(home: string): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>()
  const path = modelsConfigPath(home)
  if (!existsSync(path)) return out
  try {
    const root = readSnapshotSync<Record<string, unknown>>(path, parseJsonc).data
    for (const [provider, rawEntry] of Object.entries(asObj(root.providers))) {
      if (!isObj(rawEntry)) continue
      for (const [modelId, value] of Object.entries(asObj(rawEntry.modelOverrides))) {
        if (isObj(value)) out.set(overridesKey(provider, modelId), value)
      }
    }
  } catch { /* 解析失败返回空 */ }
  return out
}

export async function mergeModelOverride(
  home: string, expectedRevision: string, provider: string, modelId: string, override: Record<string, unknown> | null,
): Promise<string> {
  if (!validProviderName(provider)) throw new HomeError(`provider 名只能包含字母数字与 .-_：${provider}`, 400, 'invalid_request')
  if (!modelId.trim()) throw new HomeError('modelId 不能为空', 400, 'invalid_request')
  const path = modelsConfigPath(home)
  const base = existsSync(path) ? readSnapshotSync<Record<string, unknown>>(path, parseJsonc).data : {}
  const providers = { ...asObj(base.providers) }
  const entry = { ...asObj(providers[provider]) }
  const overrides = { ...asObj(entry.modelOverrides) }

  if (override === null) {
    if (!(modelId in overrides)) return readModels(home).revision
    delete overrides[modelId]
  } else {
    const cleaned = { ...override }
    for (const f of ['contextWindow', 'maxTokens'] as const) {
      if (cleaned[f] !== undefined && (typeof cleaned[f] !== 'number' || !Number.isFinite(cleaned[f]) || (cleaned[f] as number) <= 0)) {
        throw new HomeError(`${f} 必须是正数（token 数），收到 ${String(cleaned[f])}`, 400, 'invalid_request')
      }
    }
    if (cleaned.reasoning !== undefined && typeof cleaned.reasoning !== 'boolean') throw new HomeError('reasoning 必须是布尔值', 400, 'invalid_request')
    if (cleaned.input !== undefined && (!Array.isArray(cleaned.input) || cleaned.input.some((v) => v !== 'text' && v !== 'image'))) {
      throw new HomeError('input 只能是 text / image 组成的数组', 400, 'invalid_request')
    }
    overrides[modelId] = cleaned
  }

  if (Object.keys(overrides).length > 0) entry.modelOverrides = overrides
  else delete entry.modelOverrides
  if (Object.keys(entry).length > 0) providers[provider] = entry
  else delete providers[provider]

  await writeSnapshot(path, expectedRevision || undefined, () => `${JSON.stringify({ ...base, providers }, null, 2)}\n`)
  return readModels(home).revision
}

export interface StoreProviderView { provider: string; modelCount: number; checkedAt: number | null; ids: string[] }
export type CatalogSource = 'settings.default' | 'settings.enabledModels' | 'models.json' | 'models-store.json' | 'runtime'
export type ModelScope = 'all' | 'none' | 'explicit'

export interface CatalogCandidate {
  ref: string; provider: string; modelId: string; sources: CatalogSource[]
  pattern: boolean; resolvable: boolean; enabled: boolean; enabledIndex: number | null
  displayName: string | null; contextWindow: number | null; maxTokens: number | null
  reasoning: boolean | null; images: boolean | null; cost: { input: number; output: number } | null
  override: Record<string, unknown> | null; overriddenFields: string[]
}

export interface ModelCatalog {
  configured: { provider: string | null; modelId: string | null }; scope: ModelScope
  enabledModels: string[]; modelsJsonProviders: string[]; store: StoreProviderView[]
  refs: string[]; candidates: CatalogCandidate[]; catalogFetchedAt: number | null
  catalogProviders: number; modelsRevision: string
}

function readStoreProviders(home: string) {
  const path = join(home, 'models-store.json')
  if (!existsSync(path)) return []
  try {
    const data = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/u, ''))
    if (!isObj(data)) return []
    return Object.entries(data)
      .filter(([, raw]) => isObj(raw))
      .map(([provider, raw]) => {
        const entry = raw as Record<string, unknown>
        const ids = (Array.isArray(entry.models) ? entry.models : [])
          .map((m) => (isObj(m) ? m.id : undefined))
          .filter((id): id is string => typeof id === 'string')
        return { provider, checkedAt: typeof entry.checkedAt === 'number' ? entry.checkedAt : null, ids }
      })
      .sort((a, b) => a.provider.localeCompare(b.provider))
  } catch { return [] }
}

function modelsJsonModelIds(entry: Record<string, unknown>): string[] {
  const m = entry.models
  if (Array.isArray(m)) return m.map((x) => (isObj(x) ? x.id : undefined)).filter((id): id is string => typeof id === 'string')
  return isObj(m) ? Object.keys(m) : []
}

const PATTERN_CHARS = /[*?[]/
const splitRef = (ref: string) => {
  const i = ref.indexOf('/')
  return i < 0 ? { provider: '', modelId: ref } : { provider: ref.slice(0, i), modelId: ref.slice(i + 1) }
}

export function readModelCatalog(
  home: string, settings: Record<string, unknown>, runtimeCatalog: RuntimeCatalog | null = null,
): ModelCatalog {
  const provider = typeof settings.defaultProvider === 'string' ? settings.defaultProvider : null
  const modelId = typeof settings.defaultModel === 'string' ? settings.defaultModel : null
  const rawEnabled = settings.enabledModels
  const enabledModels = Array.isArray(rawEnabled) ? rawEnabled.filter((v): v is string => typeof v === 'string') : []
  const scope: ModelScope = !Array.isArray(rawEnabled) ? 'all' : enabledModels.length === 0 ? 'none' : 'explicit'
  const modelsFile = readModels(home)
  const rawStore = readStoreProviders(home)
  const overrides = readModelOverrides(home)
  const runtimeById = new Map<string, RuntimeModel>()
  for (const m of runtimeCatalog?.models ?? []) runtimeById.set(`${m.provider}/${m.id}`.toLowerCase(), m)

  const candidates = new Map<string, CatalogCandidate>()
  const add = (ref: string, source: CatalogSource, resolvable: boolean) => {
    const key = ref.toLowerCase()
    const existing = candidates.get(ref) ?? candidates.get(key)
    if (existing) {
      if (!existing.sources.includes(source)) existing.sources.push(source)
      existing.resolvable ||= resolvable
      if (source === 'settings.enabledModels' && existing.ref !== ref) {
        candidates.delete(existing.ref)
        existing.ref = ref
        candidates.set(key, existing)
      }
      return
    }
    const runtime = runtimeById.get(key) ?? null
    const override = overrides.get(key) ?? null
    const ovNum = (f: string): number | null => (typeof override?.[f] === 'number' ? (override[f] as number) : null)
    const ovIn = Array.isArray(override?.input) ? (override.input as unknown[]) : null
    candidates.set(key, {
      ref, ...splitRef(ref), sources: [source], pattern: PATTERN_CHARS.test(ref),
      resolvable: resolvable || runtime !== null, enabled: false, enabledIndex: null,
      displayName: typeof override?.name === 'string' ? override.name : (runtime?.name ?? null),
      contextWindow: ovNum('contextWindow') ?? runtime?.contextWindow ?? null,
      maxTokens: ovNum('maxTokens') ?? runtime?.maxTokens ?? null,
      reasoning: typeof override?.reasoning === 'boolean' ? override.reasoning : (runtime?.reasoning ?? null),
      images: ovIn ? ovIn.includes('image') : (runtime?.images ?? null),
      cost: runtime?.cost ?? null, override, overriddenFields: override ? Object.keys(override) : [],
    })
  }

  if (provider && modelId) add(`${provider}/${modelId}`, 'settings.default', false)
  for (const raw of modelsFile.providers) for (const id of modelsJsonModelIds(raw.entry)) add(`${raw.name}/${id}`, 'models.json', true)
  if (runtimeCatalog) for (const m of runtimeCatalog.models) add(`${m.provider}/${m.id}`, 'runtime', true)
  else for (const item of rawStore) for (const id of item.ids) add(`${item.provider}/${id}`, 'models-store.json', true)

  enabledModels.forEach((ref, index) => {
    add(ref, 'settings.enabledModels', false)
    const c = candidates.get(ref.toLowerCase())!
    c.enabled = true
    c.enabledIndex = index
  })
  if (scope === 'all') for (const c of candidates.values()) c.enabled = true

  for (const c of candidates.values()) Object.assign(c, splitRef(c.ref))
  const ordered = [...candidates.values()].sort((a, b) => {
    if (a.enabled && b.enabled && a.enabledIndex !== null && b.enabledIndex !== null) return a.enabledIndex - b.enabledIndex
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1
    return a.provider.localeCompare(b.provider) || a.ref.localeCompare(b.ref)
  })

  return {
    configured: { provider, modelId }, scope, enabledModels,
    modelsJsonProviders: modelsFile.providers.map((p) => p.name),
    store: rawStore.map((s) => ({ provider: s.provider, modelCount: s.ids.length, checkedAt: s.checkedAt, ids: s.ids.slice(0, 8) })),
    refs: ordered.map((c) => c.ref).sort(),
    candidates: ordered,
    catalogFetchedAt: runtimeCatalog?.fetchedAt ?? null,
    catalogProviders: new Set((runtimeCatalog?.models ?? []).map((m) => m.provider)).size,
    modelsRevision: modelsFile.revision,
  }
}
