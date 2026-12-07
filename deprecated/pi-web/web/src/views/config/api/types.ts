export type HomeSource = 'default' | 'env' | 'user' | 'manual'
export type HomeCreateMode = 'adopt' | 'init' | 'clone'

export interface HomeSummary {
  id: string; name: string; description?: string; path: string; listed: boolean; valid: boolean
  sources: HomeSource[]; skills: number; agents: number; mcpServers: number; packages: number
  hasModels: boolean; hasAuth: boolean; error?: string
}

export interface HomesListing { homes: HomeSummary[] }
export interface HomeCreateInput { mode: HomeCreateMode; path: string; name?: string; from?: string; includeAuth?: boolean }
export interface HomeDefaults { default: string | null }
export interface HomeCheck { home: string; valid: boolean }

export interface GeneralListing {
  revision: string; path: string; managed: Record<string, unknown>; keyCount: number; unmanagedKeys: string[]
  builtinTools: string[]; builtinToolNames: string[]; resolvedTools: string[]; isWindows: boolean; powerShellEnabled: boolean
}

export interface SkillItem { name: string; description: string; relDir: string; bytes: number; disableModelInvocation: boolean }
export interface SkillsListing { skills: SkillItem[]; warnings: string[] }
export interface SkillContent { frontmatter: Array<{ key: string; value: string }>; body: string }

export interface AgentProfileFields {
  displayName: string | null; model: string | null; thinking: string | null; tools: string[] | null
  loadSkills: boolean; loadExtensions: boolean; codemode: 'off' | 'inherit' | 'on'; mcp: 'off' | 'on'
  enabled: boolean; inheritContext: boolean; runInBackground: boolean; promptMode: 'append' | 'replace'
  maxTurns: number | null; color: string | null; isolation: 'worktree' | 'off' | null; persistSession: boolean | null
  skillsAlias: string[] | null; extensionsAlias: string[] | null
}

export interface AgentProfile {
  file: string; name: string; description: string; fields: AgentProfileFields
  presentKeys: string[]; extraKeys: string[]; unparsedKeys: string[]; body: string; revision: string; bytes: number
}

export interface AgentsSettingsView { path: string; exists: boolean; revision: string; builtInEnabled: boolean; disabledBuiltIns: string[]; maxConcurrent: number | null }
export interface AgentsListing { profiles: AgentProfile[]; settings: AgentsSettingsView }

export interface McpServerView {
  name: string; entry: Record<string, unknown>; maskedFields: string[]; varRefs: string[]; commandValues: string[]
  hiddenChars: string[]; transport: 'stdio' | 'http' | 'unknown'; enabled: boolean; exposure: 'direct' | 'deferred' | 'codemode'
  cwd: string | null; envNames: string[]; headerNames: string[]
}
export interface McpListing { path: string; exists: boolean; revision: string; servers: McpServerView[] }

export interface ProviderView { name: string; baseUrl: string; apiKeyMasked: string | null; hasApiKey: boolean; modelCount: number; entry: Record<string, unknown> }
export interface ModelsListing { path: string; exists: boolean; revision: string; providers: ProviderView[]; hadComments: boolean }

export interface ProbeResult { ok: boolean; error?: string; latencyMs?: number; status?: number; responseText?: string }
export interface DiscoveredModel { id: string; name?: string; reasoning?: true; thinkingLevelMap?: Record<string, string | null>; input?: string[]; contextWindow?: number; maxTokens?: number }
export interface DiscoveryResult { models: DiscoveredModel[]; endpoint: string }

export interface PackageEntryView { index: number; source: string; kind: 'plain' | 'object'; disabled: boolean; hasFilters: boolean; autoload: boolean; installedDir: string | null }
export interface PluginsListing { packages: PackageEntryView[]; revision: string }

export interface BuiltinExtensionEntry { id: string; fileName: string; description: string; sourceAvailable: boolean; installed: boolean; installedPath: string | null }
export interface BuiltinExtensionsListing { extensions: BuiltinExtensionEntry[]; heartbeatDetected: boolean }
export interface BuiltinInstallResult { ok: true; fileName: string; replaced: boolean; installedPath: string }
export interface BuiltinUninstallResult { ok: true; fileName: string }

export interface MutationResult { ok: true; revision: string; changed: boolean }
export interface ApiErrorBody { error: { code: string; message: string } }

export interface StoreProviderView { provider: string; modelCount: number; checkedAt: number | null; ids: string[] }
export type CatalogSource = 'settings.default' | 'settings.enabledModels' | 'models.json' | 'models-store.json' | 'runtime'

export interface CatalogCandidate {
  ref: string; provider: string; modelId: string; sources: CatalogSource[]; pattern: boolean; resolvable: boolean
  enabled: boolean; enabledIndex: number | null; displayName: string | null; contextWindow: number | null; maxTokens: number | null
  reasoning: boolean | null; images: boolean | null; cost: { input: number; output: number } | null
  override: Record<string, unknown> | null; overriddenFields: string[]
}

export type ModelScope = 'all' | 'none' | 'explicit'
export interface ModelCatalog {
  configured: { provider: string | null; modelId: string | null }; scope: ModelScope; enabledModels: string[]
  modelsJsonProviders: string[]; store: StoreProviderView[]; refs: string[]; candidates: CatalogCandidate[]
  catalogFetchedAt: number | null; catalogProviders: number; modelsRevision: string
}

export interface ChatInfo {
  sessionId: string; home: string; cwd: string; model: string | null; thinkingLevel: string | null
  sessionFile: string | null; name: string | null; state: 'idle' | 'running' | 'error'; isStreaming: boolean
  error: string | null; startedAt: number; updatedAt: number
}

export interface ChatModelOption {
  provider: string; providerName: string; id: string; name: string; reasoning: boolean; images: boolean
  thinkingLevels: string[]; thinkingLevelMap: Record<string, string | null> | null
}

export interface ChatOptions {
  models: ChatModelOption[]; isScoped: boolean; scopeWarnings: string[]; defaultModel: string | null
  defaultThinkingLevel: string | null; thinkingLevelPins: Record<string, string>
  sessionRoot: string; sessionRootExists: boolean; defaultCwd: string; catalogFetchedAt: number | null
}

export interface ChatCreateInput { home?: string; cwd?: string; model?: string; thinkingLevel?: string }
