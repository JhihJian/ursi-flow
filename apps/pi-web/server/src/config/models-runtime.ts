import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { statePaths } from '../state.ts'
import { loadSdk } from '../shared/sdk.ts'

export interface RuntimeModel {
  provider: string; id: string; name: string | null; contextWindow: number | null; maxTokens: number | null
  reasoning: boolean | null; images: boolean | null; cost: { input: number; output: number } | null
  thinkingLevels?: string[]; thinkingLevelMap?: Record<string, string | null> | null
}
export interface RuntimeProvider { id: string; name: string }
export interface RuntimeCatalog { fetchedAt: number; cwd: string; models: RuntimeModel[]; providers?: RuntimeProvider[] }

const THINKING_LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

function supportedThinkingLevels(model: { reasoning?: boolean; thinkingLevelMap?: Record<string, string | null | undefined> }): string[] {
  if (!model.reasoning) return ['off']
  return THINKING_LEVEL_ORDER.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level]
    if (mapped === null) return false
    return level === 'xhigh' || level === 'max' ? mapped !== undefined : true
  })
}

const catalogFile = (home: string) =>
  join(statePaths().catalogDir, `${createHash('sha256').update(home).digest('hex').slice(0, 16)}.json`)

export function readCachedCatalog(home: string): RuntimeCatalog | null {
  const file = catalogFile(home)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as RuntimeCatalog | null
    return parsed && typeof parsed === 'object' && Array.isArray(parsed.models) && typeof parsed.fetchedAt === 'number' ? parsed : null
  } catch { return null }
}

function writeCachedCatalog(home: string, catalog: RuntimeCatalog): void {
  const file = catalogFile(home)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp-${process.pid}`
  writeFileSync(temp, `${JSON.stringify(catalog)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(temp, file)
}

function toRuntimeModel(m: {
  provider: string; id: string; name?: string; contextWindow?: number; maxTokens?: number
  reasoning?: boolean; input?: readonly string[]; cost?: { input?: number; output?: number }
  thinkingLevelMap?: Record<string, string | null | undefined>
}): RuntimeModel {
  return {
    provider: m.provider, id: m.id,
    name: typeof m.name === 'string' && m.name !== m.id ? m.name : null,
    contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
    maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : null,
    reasoning: typeof m.reasoning === 'boolean' ? m.reasoning : null,
    images: Array.isArray(m.input) ? m.input.includes('image') : null,
    cost: m.cost && typeof m.cost.input === 'number' && typeof m.cost.output === 'number'
      ? { input: m.cost.input, output: m.cost.output } : null,
    thinkingLevels: supportedThinkingLevels(m),
    thinkingLevelMap: m.thinkingLevelMap
      ? Object.fromEntries(Object.entries(m.thinkingLevelMap).filter((e): e is [string, string | null] => e[1] === null || typeof e[1] === 'string'))
      : null,
  }
}

export async function refreshCatalog(home: string, cwd: string): Promise<RuntimeCatalog> {
  const sdk = await loadSdk()
  const settingsManager = sdk.SettingsManager.inMemory({})
  const loader = new sdk.DefaultResourceLoader({ cwd, agentDir: home, settingsManager })
  await loader.reload()
  const { session } = await sdk.createAgentSession({
    cwd, agentDir: home, resourceLoader: loader, settingsManager,
    sessionManager: sdk.SessionManager.inMemory(), noTools: 'all',
  })
  try {
    const models = session.modelRuntime.getAvailableSnapshot().map((m) => toRuntimeModel(m as never))
    const catalog: RuntimeCatalog = {
      fetchedAt: Date.now(), cwd,
      models: models.sort((a, b) => a.provider.localeCompare(b.provider) || a.id.localeCompare(b.id)),
      providers: session.modelRuntime.getProviders().map((p) => ({ id: p.id, name: p.name })),
    }
    writeCachedCatalog(home, catalog)
    return catalog
  } finally { session.dispose() }
}

export const catalogCwd = (): string => process.cwd()
