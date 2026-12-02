import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { listAgentProfiles } from './agents.ts'
import { catalogCwd, readCachedCatalog } from './models-runtime.ts'
import { loadSdk } from '../shared/sdk.ts'

export interface ChatModelOption {
  provider: string
  providerName: string
  id: string
  name: string
  reasoning: boolean
  images: boolean
  /** 该模型接受的思考档位；与 pi 的 `getSupportedThinkingLevels` 同一口径。 */
  thinkingLevels: string[]
  thinkingLevelMap: Record<string, string | null> | null
}

export interface ChatOptionsView {
  models: ChatModelOption[]
  /** `enabledModels` 真的限定了范围（解析出至少一个模型）时为 true。 */
  isScoped: boolean
  scopeWarnings: string[]
  defaultModel: string | null
  defaultThinkingLevel: string | null
  /** `enabledModels` 里用 `:level` 钉住的档位，按 `provider/modelId` 索引。 */
  thinkingLevelPins: Record<string, string>
  agents: string[]
  sessionRoot: string
  sessionRootExists: boolean
  defaultCwd: string
  /** 运行时目录采集时间；null 表示还没采集过。 */
  catalogFetchedAt: number | null
}

/**
 * 运行时候选配置快照。
 *
 * 模型候选跟 pi 的 `/model` 选择器同一份口径：`enabledModels` 决定可见范围
 * （支持 glob、模糊匹配与 `:thinkingLevel` 后缀，解析不到时回退到全部可用），
 * 不在范围内的模型不返回。思考档位按模型给，不再是一张全局表。
 */
export async function chatOptions(home: string): Promise<ChatOptionsView> {
  const sdk = await loadSdk()
  const cwd = catalogCwd()
  // 与真实会话同一份合并规则：全局 settings.json 叠加项目级 .pi/settings.json。
  const settings = sdk.SettingsManager.create(cwd, home)
  const catalog = readCachedCatalog(home)
  const all = catalog?.models ?? []
  const provider = settings.getDefaultProvider() ?? ''
  const modelId = settings.getDefaultModel() ?? ''
  const savedDefault = provider && modelId ? `${provider}/${modelId}` : null
  const root = join(home, 'sessions')

  // 目录未采集时只能回默认值：界面提示去管理台刷新目录，不编造候选。
  if (all.length === 0) {
    return {
      models: [],
      isScoped: false,
      scopeWarnings: [],
      defaultModel: savedDefault,
      defaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null,
      thinkingLevelPins: {},
      agents: listAgentProfiles(home).map((profile) => profile.file.replace(/\.md$/i, '')),
      sessionRoot: root,
      sessionRootExists: existsSync(root) && statSync(root).isDirectory(),
      defaultCwd: process.cwd(),
      catalogFetchedAt: catalog?.fetchedAt ?? null,
    }
  }

  // 范围解析只用模型表本身（provider / id / name），不需要再起一次运行时。
  const patterns = (settings.getEnabledModels() ?? []).map((item) => item.trim()).filter(Boolean)
  const scope =
    patterns.length > 0
      ? await sdk.resolveModelScopeWithDiagnostics(patterns, {
          getAvailable: async () => all,
        } as never)
      : { scopedModels: [], diagnostics: [] }
  const isScoped = scope.scopedModels.length > 0
  const visible = isScoped ? scope.scopedModels.map((scoped) => scoped.model) : all
  const pins = new Map<string, string>()
  for (const scoped of scope.scopedModels) {
    if (scoped.thinkingLevel) pins.set(modelRef(scoped.model), scoped.thinkingLevel)
  }

  const providerNames = new Map((catalog?.providers ?? []).map((entry) => [entry.id, entry.name]))
  const byRef = new Map(all.map((model) => [modelRef(model), model]))
  const models: ChatModelOption[] = visible.map((model) => {
    const ref = modelRef(model)
    const meta = byRef.get(ref)
    return {
      provider: model.provider,
      providerName: providerNames.get(model.provider) ?? model.provider,
      id: model.id,
      name: meta?.name ?? model.id,
      reasoning: meta?.reasoning ?? false,
      images: meta?.images ?? false,
      thinkingLevels: meta?.thinkingLevels ?? (meta?.reasoning ? ['off', 'minimal', 'low', 'medium', 'high'] : ['off']),
      thinkingLevelMap: meta?.thinkingLevelMap ?? null,
    }
  })

  // 默认模型：settings 的默认值在范围内才生效，否则用范围首项，再退到首个可见模型。
  const defaultModel =
    savedDefault && models.some((model) => modelRef(model) === savedDefault)
      ? savedDefault
      : (visible[0] ? modelRef(visible[0]) : null)

  // 思考级别：`:level` 钉住 > 该模型的单独设置 > 全局默认，与 pi 启动时一致。
  const [defaultProvider, defaultModelId] = defaultModel ? splitModelRef(defaultModel) : ['', '']
  const defaultThinkingLevel = defaultModel
    ? clampThinking(
        pins.get(defaultModel) ??
          settings.getModelThinkingLevel(defaultProvider, defaultModelId) ??
          settings.getDefaultThinkingLevel() ??
          '',
        byRef.get(defaultModel)?.thinkingLevels ?? [],
      )
    : (settings.getDefaultThinkingLevel() ?? null)

  return {
    models,
    isScoped,
    scopeWarnings: scope.diagnostics.map((diagnostic) => diagnostic.message),
    defaultModel,
    defaultThinkingLevel,
    thinkingLevelPins: Object.fromEntries(pins),
    agents: listAgentProfiles(home).map((profile) => profile.file.replace(/\.md$/i, '')),
    sessionRoot: root,
    sessionRootExists: existsSync(root) && statSync(root).isDirectory(),
    defaultCwd: process.cwd(),
    catalogFetchedAt: catalog?.fetchedAt ?? null,
  }
}

function splitModelRef(ref: string): [string, string] {
  const slash = ref.indexOf('/')
  return slash <= 0 ? ['', ''] : [ref.slice(0, slash), ref.slice(slash + 1)]
}

function modelRef(model: { provider: string; id: string }): string {
  return `${model.provider}/${model.id}`
}

const THINKING_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function clampThinking(level: string, supported: readonly string[]): string | null {
  if (!level) return supported[0] ?? null
  if (supported.length === 0 || supported.includes(level)) return level
  const index = THINKING_ORDER.indexOf(level)
  if (index === -1) return supported[0] ?? null
  for (let i = index; i < THINKING_ORDER.length; i += 1) {
    if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  }
  for (let i = index - 1; i >= 0; i -= 1) {
    if (supported.includes(THINKING_ORDER[i])) return THINKING_ORDER[i]
  }
  return supported[0] ?? null
}
