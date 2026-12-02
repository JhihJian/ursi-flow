import { statSync, unlinkSync, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { listAgentProfiles, THINKING_LEVELS as AGENT_THINKING_LEVELS, type AgentProfile } from '../config/agents.ts'
import { HomeError } from '../shared/pi-home.ts'
import { loadSdk, type Sdk } from '../shared/sdk.ts'

/**
 * 无头任务会话运行时：为一次性无头任务（`session-task.ts`）提供统一的装配与释放逻辑。
 *
 * 多轮交互对话已直接复用原生 `pi` CLI TUI，不再在服务端进程内装配交互运行时。
 */

export const THINKING_LEVELS = AGENT_THINKING_LEVELS
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

export type SdkModule = Sdk
export type AgentSession = Awaited<ReturnType<Sdk['createAgentSession']>>['session']

export interface AssemblyOptions {
  /** 已 realpath 的 pi home。 */
  home: string
  cwd?: string
  /** `provider/modelId`。 */
  model?: string
  thinkingLevel?: string
  subagent?: string | null
}

export interface AssembledSession {
  sdk: Sdk
  session: AgentSession
  home: string
  cwd: string
  /** 实际生效的模型，写成 `provider/modelId`；取不到时为 null。 */
  model: string | null
  thinkingLevel: string | null
  fallbackMessage: string | null
  sessionFile: string | null
  sessionId: string
}

/** 会话根：pi 的默认布局就是 `<home>/sessions`。 */
export function sessionRoot(home: string): string {
  return join(home, 'sessions')
}

export function normalizeThinkingLevel(raw: string | null | undefined): ThinkingLevel | null {
  if (!raw) return null
  if (!(THINKING_LEVELS as readonly string[]).includes(raw)) {
    throw new HomeError(
      `thinkingLevel 只能是 ${THINKING_LEVELS.join(' / ')}，收到 ${raw}`,
      400,
      'invalid_request',
    )
  }
  return raw as ThinkingLevel
}

export function resolveCwd(raw: string | undefined): string {
  if (!raw || !raw.trim()) return process.cwd()
  const expanded = raw.trim().startsWith('~') ? join(homedir(), raw.trim().slice(1)) : raw.trim()
  const target = resolve(expanded)
  try {
    if (!statSync(target).isDirectory()) {
      throw new HomeError(`cwd 不是目录：${target}`, 400, 'invalid_request')
    }
  } catch (error) {
    if (error instanceof HomeError) throw error
    throw new HomeError(`cwd 不存在：${target}`, 404, 'cwd_not_found')
  }
  return target
}

/**
 * 找一个 subagent 定义：先按文件名，再按 frontmatter 的 name（都不区分大小写）。
 */
export function resolveSubagent(home: string, name: string): AgentProfile {
  const wanted = name.trim().toLowerCase()
  const profiles = listAgentProfiles(home)
  const found = profiles.find(
    (p) => p.file.replace(/\.md$/i, '').toLowerCase() === wanted || p.name.toLowerCase() === wanted,
  )
  if (!found) {
    const known = profiles.map((p) => p.file.replace(/\.md$/i, ''))
    throw new HomeError(
      `该 pi home 里没有这个 subagent：${name}${known.length ? `（可选：${known.join('、')}）` : '（agents/ 目录为空）'}`,
      404,
      'subagent_not_found',
    )
  }
  return found
}

/** 从 subagent 定义的 frontmatter 取一个标量值（extraKeys 是 "key: value" 原样行）。 */
export function subagentScalar(profile: AgentProfile, key: string): string | null {
  for (const line of profile.extraKeys) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*):\s*(.*)$/.exec(line.trim())
    if (m && m[1].toLowerCase() === key.toLowerCase()) {
      return m[2].replace(/^["']|["']$/g, '').trim() || null
    }
  }
  return null
}

/** subagent 的 `tools:` 是逗号分隔的工具名；空值或 "none" 表示不给工具。 */
export function parseSubagentTools(raw: string | null): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name && name.toLowerCase() !== 'none')
}

function resolveModel(
  runtime: { getModel: (provider: string, modelId: string) => unknown },
  raw: string,
  home: string,
): unknown {
  const slash = raw.indexOf('/')
  if (slash <= 0 || slash === raw.length - 1) {
    throw new HomeError(`model 需要写成 provider/modelId（收到 ${raw}）`, 400, 'invalid_request')
  }
  const provider = raw.slice(0, slash)
  const modelId = raw.slice(slash + 1)
  const model = runtime.getModel(provider, modelId)
  if (!model) {
    throw new HomeError(
      `该 pi home 里没有这个模型：${raw}（检查 ${join(home, 'models.json')} 与 pi 内置模型列表）`,
      404,
      'model_not_found',
    )
  }
  return model
}

function selectInitialModel(
  scoped: ReadonlyArray<{ model: { provider: string; id: string }; thinkingLevel?: string }>,
  available: ReadonlyArray<{ provider: string; id: string }>,
  settings: {
    getDefaultProvider(): string | undefined
    getDefaultModel(): string | undefined
    getModelThinkingLevel(provider: string, modelId: string): string | undefined
    getDefaultThinkingLevel(): string | undefined
  },
): { model?: unknown; thinkingLevel?: ThinkingLevel } {
  const ref = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`
  const provider = settings.getDefaultProvider()
  const modelId = settings.getDefaultModel()
  const savedDefault = provider && modelId ? `${provider}/${modelId}` : null
  const defaultScoped = savedDefault ? scoped.find((entry) => ref(entry.model) === savedDefault) : undefined
  const chosen = defaultScoped ?? scoped[0]
  const model =
    chosen?.model ??
    (savedDefault ? available.find((entry) => ref(entry) === savedDefault) : undefined) ??
    available[0]
  if (!model) return {}
  const pin =
    chosen?.thinkingLevel ?? scoped.find((entry) => ref(entry.model) === ref(model))?.thinkingLevel
  const level =
    pin ??
    settings.getModelThinkingLevel(model.provider, model.id) ??
    settings.getDefaultThinkingLevel() ??
    undefined
  return { model, ...(level ? { thinkingLevel: level as ThinkingLevel } : {}) }
}

/**
 * 装配一个新无头任务 AgentSession。参数校验全部前置：不装 SDK 也能拿到明确的参数错误。
 */
export async function assembleSession(options: AssemblyOptions): Promise<AssembledSession> {
  const thinking = normalizeThinkingLevel(options.thinkingLevel)
  const subagent = options.subagent ? resolveSubagent(options.home, options.subagent) : null
  const cwd = resolveCwd(options.cwd)

  const sdk = await loadSdk()
  const services = await sdk.createAgentSessionServices({
    cwd,
    agentDir: options.home,
    ...(subagent
      ? { resourceLoaderOptions: { appendSystemPromptOverride: (base: string[]) => [...base, subagent.body] } }
      : {}),
  })
  const { settingsManager, modelRuntime } = services

  const patterns = settingsManager.getEnabledModels() ?? []
  const available = await modelRuntime.getAvailable()
  let scoped: Array<{ model: { provider: string; id: string }; thinkingLevel?: string }> = []
  if (patterns.length > 0 && available.length > 0) {
    const resolved = await sdk.resolveModelScopeWithDiagnostics(patterns, modelRuntime)
    scoped = resolved.scopedModels
  }

  const subagentTools = subagent ? parseSubagentTools(subagentScalar(subagent, 'tools')) : null
  const explicitModelRef = options.model ?? (subagent ? subagentScalar(subagent, 'model') : null)
  const subagentThinking = subagent ? normalizeThinkingLevel(subagentScalar(subagent, 'thinking')) : null

  const explicitModel = explicitModelRef ? resolveModel(modelRuntime, explicitModelRef, options.home) : null
  const initial = selectInitialModel(scoped, available, settingsManager)
  const model = explicitModel ?? initial.model ?? null
  const effectiveThinking = thinking ?? subagentThinking ?? initial.thinkingLevel ?? null

  const created = await sdk.createAgentSession({
    cwd,
    agentDir: options.home,
    resourceLoader: services.resourceLoader,
    settingsManager,
    modelRuntime,
    scopedModels: scoped as never,
    ...(model ? { model: model as never } : {}),
    ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
    ...(subagentTools && subagentTools.length > 0 ? { tools: subagentTools } : {}),
  })
  const session = created.session
  const effectiveModel = session.model
  return {
    sdk,
    session,
    home: options.home,
    cwd,
    model: effectiveModel ? `${effectiveModel.provider}/${effectiveModel.id}` : null,
    thinkingLevel: session.thinkingLevel ?? null,
    fallbackMessage: created.modelFallbackMessage ?? null,
    sessionFile: session.sessionManager.getSessionFile() ?? null,
    sessionId: session.sessionManager.getSessionId(),
  }
}

/**
 * 释放一个无头任务会话：先中止，再释放，等凭据落盘，最后清理本进程心跳文件。
 */
export async function disposeSession(session: AgentSession, home?: string | null): Promise<void> {
  const sessionId = session.sessionManager.getSessionId()
  try {
    await session.abort()
  } catch {
    /* 释放必须走完 */
  }
  try {
    session.dispose()
  } catch {
    /* 同上 */
  }
  try {
    await session.modelRuntime.settleCredentialWrites()
  } catch {
    /* 凭据落盘失败不该挡住释放 */
  }
  if (home) clearOwnHeartbeat(home, sessionId)
}

function clearOwnHeartbeat(home: string, sessionId: string): void {
  const file = join(home, 'state', 'running-sessions', `${sessionId}.json`)
  if (!existsSync(file)) return
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown }
    if (typeof raw.pid === 'number' && raw.pid !== process.pid) return
    unlinkSync(file)
  } catch {
    /* 心跳是旁路信息，失败不影响释放 */
  }
}
