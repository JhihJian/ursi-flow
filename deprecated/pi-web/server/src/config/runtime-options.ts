import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { listAgentProfiles } from './agents.ts'
import { catalogCwd, readCachedCatalog } from './models-runtime.ts'
import { loadSdk } from '../shared/sdk.ts'

export interface ChatModelOption {
  provider: string; providerName: string; id: string; name: string
  reasoning: boolean; images: boolean; thinkingLevels: string[]; thinkingLevelMap: Record<string, string | null> | null
}

export interface ChatOptionsView {
  models: ChatModelOption[]; isScoped: boolean; scopeWarnings: string[]; defaultModel: string | null
  defaultThinkingLevel: string | null; thinkingLevelPins: Record<string, string>; agents: string[]
  sessionRoot: string; sessionRootExists: boolean; defaultCwd: string; catalogFetchedAt: number | null
}

const modelRef = (m: { provider: string; id: string }) => `${m.provider}/${m.id}`
const THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function clampThinking(level: string, supported: readonly string[]): string | null {
  if (!level) return supported[0] ?? null
  if (supported.length === 0 || supported.includes(level)) return level
  const idx = THINKING_ORDER.indexOf(level)
  if (idx === -1) return supported[0] ?? null
  for (let i = idx; i < THINKING_ORDER.length; i += 1) if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  for (let i = idx - 1; i >= 0; i -= 1) if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  return supported[0] ?? null
}

export async function chatOptions(home: string): Promise<ChatOptionsView> {
  const sdk = await loadSdk()
  const settings = sdk.SettingsManager.create(catalogCwd(), home)
  const catalog = readCachedCatalog(home)
  const all = catalog?.models ?? []
  const provider = settings.getDefaultProvider() ?? '', modelId = settings.getDefaultModel() ?? ''
  const savedDefault = provider && modelId ? `${provider}/${modelId}` : null
  const sessionRoot = join(home, 'sessions')
  const base = {
    agents: listAgentProfiles(home).map((p) => p.file.replace(/\.md$/i, '')),
    sessionRoot,
    sessionRootExists: existsSync(sessionRoot) && statSync(sessionRoot).isDirectory(),
    defaultCwd: process.cwd(),
    catalogFetchedAt: catalog?.fetchedAt ?? null,
  }
  if (all.length === 0) {
    return {
      ...base, models: [], isScoped: false, scopeWarnings: [],
      defaultModel: savedDefault, defaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null, thinkingLevelPins: {},
    }
  }

  const patterns = (settings.getEnabledModels() ?? []).map((x) => x.trim()).filter(Boolean)
  const scope = patterns.length > 0
    ? await sdk.resolveModelScopeWithDiagnostics(patterns, { getAvailable: async () => all } as never)
    : { scopedModels: [], diagnostics: [] }
  const isScoped = scope.scopedModels.length > 0
  const visible = isScoped ? scope.scopedModels.map((s) => s.model) : all
  const pins = new Map<string, string>()
  for (const s of scope.scopedModels) if (s.thinkingLevel) pins.set(modelRef(s.model), s.thinkingLevel)

  const providerNames = new Map((catalog?.providers ?? []).map((e) => [e.id, e.name]))
  const byRef = new Map(all.map((m) => [modelRef(m), m]))
  const models: ChatModelOption[] = visible.map((m) => {
    const meta = byRef.get(modelRef(m))
    return {
      provider: m.provider, providerName: providerNames.get(m.provider) ?? m.provider,
      id: m.id, name: meta?.name ?? m.id, reasoning: meta?.reasoning ?? false, images: meta?.images ?? false,
      thinkingLevels: meta?.thinkingLevels ?? (meta?.reasoning ? ['off', 'minimal', 'low', 'medium', 'high'] : ['off']),
      thinkingLevelMap: meta?.thinkingLevelMap ?? null,
    }
  })

  const defaultModel = savedDefault && models.some((m) => modelRef(m) === savedDefault)
    ? savedDefault : (visible[0] ? modelRef(visible[0]) : null)
  const slash = defaultModel ? defaultModel.indexOf('/') : -1
  const [dp, dm] = slash > 0 ? [defaultModel!.slice(0, slash), defaultModel!.slice(slash + 1)] : ['', '']
  const defaultThinkingLevel = defaultModel
    ? clampThinking(pins.get(defaultModel) ?? settings.getModelThinkingLevel(dp, dm) ?? settings.getDefaultThinkingLevel() ?? '', byRef.get(defaultModel)?.thinkingLevels ?? [])
    : (settings.getDefaultThinkingLevel() ?? null)

  return {
    ...base, models, isScoped, scopeWarnings: scope.diagnostics.map((d) => d.message),
    defaultModel, defaultThinkingLevel, thinkingLevelPins: Object.fromEntries(pins),
  }
}
