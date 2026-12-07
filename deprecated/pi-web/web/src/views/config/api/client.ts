import type {
  HomeCreateInput, HomeSummary, HomesListing, AgentProfile, AgentProfileFields, AgentsListing,
  GeneralListing, HomeCheck, HomeDefaults, McpListing, ModelCatalog, ModelsListing,
  MutationResult, PluginsListing, BuiltinExtensionsListing, BuiltinInstallResult, BuiltinUninstallResult,
  ProbeResult, DiscoveryResult, SkillContent, SkillsListing, ChatInfo, ChatOptions, ChatCreateInput,
} from './types'

function apiUrl(base: string | (() => string), path: string): string {
  const value = typeof base === 'function' ? base() : base
  return `${value.replace(/\/+$/, '')}${path}`
}

let defaultBase = ''
export function configureApiBase(base: string): void { defaultBase = base }

export class ApiError extends Error {
  readonly code: string
  readonly status: number
  readonly details: Record<string, unknown>
  constructor(status: number, code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

async function send<T>(base: string | (() => string), method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(new URL(apiUrl(base, path), window.location.origin), {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json: unknown = null
  try { json = text ? JSON.parse(text) : null } catch { /* ignore */ }
  if (!res.ok) {
    const err = (json as { error?: { code?: string; message?: string; details?: Record<string, unknown> } } | null)?.error
    throw new ApiError(res.status, err?.code ?? 'http_error', err?.message ?? `HTTP ${res.status}`, err?.details ?? {})
  }
  return json as T
}

function request<T>(base: string | (() => string), method: string, path: string, home: string, body?: unknown): Promise<T> {
  const sep = path.includes('?') ? '&' : '?'
  return send<T>(base, method, `${path}${sep}home=${encodeURIComponent(home)}`, body)
}

export interface SessionEntity {
  id: string
  kind: 'chat' | 'task' | 'cli' | 'subagent'
  state: 'discovered' | 'loading' | 'ready' | 'running' | 'failed'
  filePath: string | null
  cwd: string
  title: string | null
  parentFile: string | null
  origin: { kind: 'home'; homeId: string; homePath: string } | { kind: 'external'; rootPath: string }
  runtimes: Array<{ instanceId: string; origin: 'local' | 'process'; host: string; pid: number; status: 'idle' | 'running'; updatedAt: number }>
  model: { provider: string; modelId: string; thinkingLevel: string } | null
  error: { message: string; phase: 'assemble' | 'turn' } | null
  stateSince: number
  seenAt: number
  capabilities?: { occupied: boolean }
}

export interface RuntimeProfileView {
  homeId: string
  revision: number
  models: {
    candidates: ChatOptions['models']
    default: string | null
    defaultThinkingLevel: string | null
    isScoped: boolean
    scopeWarnings: string[]
    thinkingLevelPins: Record<string, string>
  }
  subagents: string[]
  cwdDefault: string
  sessionsRoot: string
  catalog: { fetchedAt: number | null }
}

export type * from './types'

export function createApiClient(base: string | (() => string) = '') {
  return {
    homeDefaults: () => send<HomeDefaults>(base, 'GET', '/api/homes/defaults'),
    homeCheck: (home: string) => request<HomeCheck>(base, 'GET', '/api/homes/check', home),
    getHomes: () => send<HomesListing>(base, 'GET', '/api/homes'),
    createHome: (input: HomeCreateInput) => send<{ home: HomeSummary }>(base, 'POST', '/api/homes', input),
    updateHome: (id: string, patch: { name?: string; description?: string }) => send<{ home: HomeSummary }>(base, 'PATCH', '/api/homes', { id, ...patch }),
    removeHome: (id: string) => send<{ ok: true }>(base, 'DELETE', '/api/homes', { id }),
    getGeneral: (home: string) => request<GeneralListing>(base, 'GET', '/api/config/general', home),
    putGeneralKey: (home: string, key: string, value: unknown, revision: string) => request<MutationResult>(base, 'PUT', '/api/config/general/key', home, { key, value, revision }),
    putGeneralTools: (home: string, builtinTools: string[], revision: string) => request<MutationResult>(base, 'PUT', '/api/config/general/tools', home, { builtinTools, revision }),
    putGeneralShell: (home: string, powerShell: boolean, revision: string) => request<MutationResult>(base, 'PUT', '/api/config/general/shell', home, { powerShell, revision }),
    putGeneralModel: (home: string, provider: string, modelId: string, revision: string) => request<MutationResult>(base, 'PUT', '/api/config/general/model', home, { provider, modelId, revision }),
    getSkills: (home: string) => request<SkillsListing>(base, 'GET', '/api/config/skills', home),
    getSkillContent: (home: string, relDir: string) => request<SkillContent>(base, 'GET', `/api/config/skills/content?relDir=${encodeURIComponent(relDir)}`, home),
    toggleSkill: (home: string, relDir: string, disabled: boolean) => request<{ ok: true; disabled: boolean }>(base, 'POST', '/api/config/skills/toggle', home, { relDir, disabled }),
    getAgents: (home: string) => request<AgentsListing>(base, 'GET', '/api/config/agents', home),
    putAgentProfile: (home: string, payload: { file: string; name: string; description: string; fields: AgentProfileFields; presentKeys: string[]; extraKeys: string[]; body: string; revision: string }) =>
      request<MutationResult & { file: string; profile: AgentProfile }>(base, 'PUT', '/api/config/agents/profile', home, payload),
    deleteAgentProfile: (home: string, file: string) => request<{ ok: true }>(base, 'DELETE', '/api/config/agents/profile', home, { file }),
    putAgentsSettings: (home: string, payload: { builtInEnabled: boolean; disabledBuiltIns: string[]; maxConcurrent: number | null; revision: string }) =>
      request<MutationResult & { settings: AgentsListing['settings'] }>(base, 'PUT', '/api/config/agents/settings', home, payload),
    getMcp: (home: string) => request<McpListing>(base, 'GET', '/api/config/mcp', home),
    putMcpServers: (home: string, servers: Record<string, Record<string, unknown> | null>, revision: string) => request<MutationResult>(base, 'PUT', '/api/config/mcp/servers', home, { servers, revision }),
    putMcpServerState: (home: string, name: string, patch: { enabled?: boolean; exposure?: 'direct' | 'deferred' | 'codemode' }, revision: string) =>
      request<MutationResult>(base, 'PUT', '/api/config/mcp/server', home, { name, ...patch, revision }),
    getModels: (home: string) => request<ModelsListing>(base, 'GET', '/api/config/models', home),
    getModelCatalog: (home: string) => request<ModelCatalog>(base, 'GET', '/api/config/models/catalog', home),
    refreshModelCatalog: (home: string) => request<ModelCatalog>(base, 'POST', '/api/config/models/catalog/refresh', home),
    putModelProviders: (home: string, providers: Record<string, Record<string, unknown> | null>, revision: string) => request<MutationResult>(base, 'PUT', '/api/config/models/providers', home, { providers, revision }),
    testModel: (home: string, providerName: string, provider: Record<string, unknown>, model: Record<string, unknown>) => request<ProbeResult>(base, 'POST', '/api/config/models/test', home, { providerName, provider, model }),
    discoverModels: (home: string, providerName: string, provider: Record<string, unknown>) => request<DiscoveryResult>(base, 'POST', '/api/config/models/discover', home, { providerName, provider }),
    putModelOverride: (home: string, provider: string, modelId: string, override: Record<string, unknown> | null, revision: string) =>
      request<MutationResult>(base, 'PUT', '/api/config/models/override', home, { provider, modelId, override, revision }),
    getPlugins: (home: string) => request<PluginsListing>(base, 'GET', '/api/config/plugins', home),
    mutatePluginEntry: (home: string, action: 'enable' | 'disable' | 'remove', index: number, revision: string) => request<MutationResult>(base, 'POST', '/api/config/plugins/entry', home, { action, index, revision }),
    getBuiltinExtensions: (home: string) => request<BuiltinExtensionsListing>(base, 'GET', '/api/config/plugins/builtin', home),
    installBuiltinExtension: (home: string, id: string) => request<BuiltinInstallResult>(base, 'POST', '/api/config/plugins/builtin/install', home, { id }),
    uninstallBuiltinExtension: (home: string, id: string) => request<BuiltinUninstallResult>(base, 'POST', '/api/config/plugins/builtin/uninstall', home, { id }),
    getChatOptions: async (home: string): Promise<ChatOptions> => {
      const profile = await send<RuntimeProfileView>(base, 'GET', `/api/homes/runtime-profile?home=${encodeURIComponent(home)}`)
      return {
        models: profile.models.candidates, isScoped: profile.models.isScoped, scopeWarnings: profile.models.scopeWarnings,
        defaultModel: profile.models.default, defaultThinkingLevel: profile.models.defaultThinkingLevel,
        thinkingLevelPins: profile.models.thinkingLevelPins, sessionRoot: profile.sessionsRoot,
        sessionRootExists: true, defaultCwd: profile.cwdDefault, catalogFetchedAt: profile.catalog.fetchedAt,
      }
    },
    createChat: async (input: ChatCreateInput): Promise<ChatInfo> => {
      const created = await send<{ session: SessionEntity | null; chat?: ChatInfo }>(base, 'POST', '/api/sessions', input)
      if (created.chat) return created.chat
      const entity = created.session
      if (!entity) throw new ApiError(500, 'session_missing', '服务端没有返回会话实体')
      const local = entity.runtimes.find((f) => f.origin === 'local')
      return {
        sessionId: entity.id,
        home: entity.origin.kind === 'home' ? entity.origin.homePath : '',
        cwd: entity.cwd,
        model: entity.model ? `${entity.model.provider}/${entity.model.modelId}` : null,
        thinkingLevel: entity.model?.thinkingLevel || null,
        sessionFile: entity.filePath,
        name: entity.title,
        state: entity.state === 'running' ? 'running' : entity.state === 'failed' ? 'error' : 'idle',
        isStreaming: local?.status === 'running',
        error: entity.error?.message ?? null,
        startedAt: entity.stateSince,
        updatedAt: entity.seenAt,
      }
    },
    closeChat: (sessionId: string) => send<{ ok: true }>(base, 'POST', `/api/sessions/${encodeURIComponent(sessionId)}/evict`),
  }
}

export const api = createApiClient(() => defaultBase)
