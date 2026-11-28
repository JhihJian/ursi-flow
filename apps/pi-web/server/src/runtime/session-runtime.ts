import { realpathSync, statSync, unlinkSync, readFileSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { listAgentProfiles, THINKING_LEVELS as AGENT_THINKING_LEVELS, type AgentProfile } from '../config/agents.ts'
import { HomeError } from '../shared/pi-home.ts'
import { loadSdk, type Sdk } from '../shared/sdk.ts'

/**
 * 会话运行时：一次性任务与交互对话共用的一套装配与释放逻辑。
 *
 * 两者的差别只在使用方式：任务跑一轮就 dispose，对话保持着接收事件、可以继续发。
 * 装配规则必须只有一份，否则 home / 模型 / subagent 的校验口径会分叉。
 *
 * 为什么不自建 SessionManager：`createAgentSession` 默认按 `agentDir + cwd` 把会话
 * 写进 `<home>/sessions/--<escaped-cwd>--/`，与 pi CLI / pi-web 的分组规则一致。
 * 续聊时才显式 `SessionManager.open(file)`。
 */

/** 与 pi 的 ThinkingLevel 一致，直接复用 agent profile 那份定义，避免两处口径分叉。 */
export const THINKING_LEVELS = AGENT_THINKING_LEVELS
export type ThinkingLevel = (typeof THINKING_LEVELS)[number]

export type SdkModule = Sdk
export type AgentSession = Awaited<ReturnType<Sdk['createAgentSession']>>['session']
type ExtensionUIContext = NonNullable<Parameters<AgentSession['bindExtensions']>[0]['uiContext']>

export interface AssemblyOptions {
  /** 已 realpath 的 pi home。 */
  home: string
  /**
   * 新建会话时是它的工作目录；续聊或分叉时是覆盖会话头里的 cwd：原目录已删或
   * 挪走时由调用方让用户重选后带上来。
   */
  cwd?: string
  /** `provider/modelId`。 */
  model?: string
  thinkingLevel?: string
  subagent?: string | null
  /** 续聊：只接受落在该 home 的 sessions/ 下的绝对路径。 */
  sessionFile?: string | null
  /**
   * 分叉：源会话正被别的进程写着，不能续写同一个文件。把源文件除头以外的条目
   * 复制成新会话再装配，新会话落在源文件所在目录。与 `sessionFile` 互斥。
   */
  forkFrom?: { file: string; cwd: string } | null
  uiContext?: ExtensionUIContext
  abortHandler?: () => void
}

export interface AssembledSession {
  sdk: Sdk
  session: AgentSession
  home: string
  cwd: string
  /** 实际生效的模型，写成 `provider/modelId`；取不到时为 null。 */
  model: string | null
  thinkingLevel: string | null
  /** 会话恢复时模型被回退的说明，交给调用方回显。 */
  fallbackMessage: string | null
  sessionFile: string | null
  sessionId: string
}

/** 会话根：pi 的默认布局就是 `<home>/sessions`，管理台与对话都用这一个口径。 */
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
  // 不传时用服务进程的当前目录，与 pi CLI 的默认行为一致；home 只是配置来源。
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
 * 这些文件就是会话内 Agent 工具的 subagent_type 取值。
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

/** "provider/modelId" 解析到 Model；找不到就明确报错，不静默回落到默认模型。 */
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

/**
 * 续聊的会话文件必须落在该 home 的 sessions/ 下。
 *
 * `SessionManager.open` 对不存在的路径会直接新建文件，不校验归属的话，任何调用方
 * 都能借服务端在任意路径写 JSONL，并让工具在 header 记录的任意目录里执行。
 */
export function assertSessionFileIn(home: string, raw: string): string {
  if (!raw.trim()) throw new HomeError('sessionFile 不能为空', 400, 'invalid_request')
  const expanded = raw.trim().startsWith('~') ? join(homedir(), raw.trim().slice(1)) : raw.trim()
  const target = resolve(expanded)
  let real: string
  try {
    real = realpathSync(target)
  } catch {
    throw new HomeError(`会话文件不存在：${target}`, 404, 'session_not_found')
  }
  let root: string
  try {
    root = realpathSync(sessionRoot(home))
  } catch {
    throw new HomeError(`${home} 下没有 sessions 目录`, 404, 'session_not_found')
  }
  if (!real.startsWith(`${root}${sep}`)) {
    throw new HomeError(`会话文件不在该 pi home 的 sessions 目录里：${real}`, 400, 'invalid_session_file')
  }
  return real
}

/**
 * 新会话的初始模型与思考级别。
 *
 * 与 `chatOptions` 的默认值同一份规则：settings 的默认模型在范围内才生效，
 * 否则用范围首项，再退到首个可用模型；思考级别按「范围里的 :level 钉住 >
 * 该模型的单独设置 > 全局默认」取。SDK 的 `createAgentSession` 在未传 model 时
 * 固定用 `scopedModels: []` 选初始模型（见 SDK 内部 `findInitialModel`），
 * 因此范围与钉住值必须由调用方先算出来。
 */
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
 * 装配一个 AgentSession。参数校验全部前置：不装 SDK 也能拿到明确的参数错误。
 */
export async function assembleSession(options: AssemblyOptions): Promise<AssembledSession> {
  const thinking = normalizeThinkingLevel(options.thinkingLevel)
  const subagent = options.subagent ? resolveSubagent(options.home, options.subagent) : null

  const resumeFile = options.sessionFile ? assertSessionFileIn(options.home, options.sessionFile) : null
  const forkSource = options.forkFrom ? assertSessionFileIn(options.home, options.forkFrom.file) : null
  if (resumeFile && forkSource) {
    throw new HomeError('sessionFile 与 forkFrom 只能传一个', 400, 'invalid_request')
  }
  const cwdOverride = options.cwd && options.cwd.trim() ? resolveCwd(options.cwd) : null

  const sdk = await loadSdk()
  // 续写：原目录没了但调用方重选过，就用重选的。
  // 分叉：新会话落在源文件所在目录，cwd 同原会话（原目录没了同样用重选的）。
  const sessionManager = resumeFile
    ? sdk.SessionManager.open(resumeFile, undefined, cwdOverride ?? undefined)
    : forkSource
      ? sdk.SessionManager.forkFrom(forkSource, cwdOverride ?? resolveCwd(options.forkFrom!.cwd), dirname(forkSource))
      : null
  const cwd = sessionManager ? resolveCwd(sessionManager.getCwd()) : resolveCwd(options.cwd)

  // 服务先建出来：它把该 home 的扩展与它们注册的 provider 都装进 modelRuntime。
  // 不先做这一步，扩展注册的模型在下面的范围解析与显式模型校验里会找不到。
  const services = await sdk.createAgentSessionServices({
    cwd,
    agentDir: options.home,
    // subagent 正文就是这个子会话的系统提示：追加在 pi 默认系统提示之后，
    // 替换会把工具协议一并丢掉。续聊时 transcript 里已经有那套提示，不再追加。
    ...(subagent && !resumeFile
      ? { resourceLoaderOptions: { appendSystemPromptOverride: (base: string[]) => [...base, subagent.body] } }
      : {}),
  })
  const { settingsManager, modelRuntime } = services

  // enabledModels 的范围与 :thinkingLevel 钉住交给 pi 自己的解析器（glob、模糊匹配都支持）。
  const patterns = settingsManager.getEnabledModels() ?? []
  const available = await modelRuntime.getAvailable()
  let scoped: Array<{ model: { provider: string; id: string }; thinkingLevel?: string }> = []
  if (patterns.length > 0 && available.length > 0) {
    const resolved = await sdk.resolveModelScopeWithDiagnostics(patterns, modelRuntime)
    scoped = resolved.scopedModels
  }

  // subagent 定义的其余约束：frontmatter 的 tools / model / thinking。
  const subagentTools = subagent ? parseSubagentTools(subagentScalar(subagent, 'tools')) : null
  const explicitModelRef =
    options.model ?? (subagent && !resumeFile ? subagentScalar(subagent, 'model') : null)
  const subagentThinking =
    subagent && !resumeFile ? normalizeThinkingLevel(subagentScalar(subagent, 'thinking')) : null

  // 续聊沿用会话文件里的模型与思考级别，不重选。
  const explicitModel = explicitModelRef ? resolveModel(modelRuntime, explicitModelRef, options.home) : null
  const initial = resumeFile ? {} : selectInitialModel(scoped, available, settingsManager)
  const model = explicitModel ?? initial.model ?? null
  const effectiveThinking = resumeFile
    ? thinking
    : (thinking ?? subagentThinking ?? initial.thinkingLevel ?? null)

  const created = await sdk.createAgentSession({
    cwd,
    agentDir: options.home,
    resourceLoader: services.resourceLoader,
    settingsManager,
    modelRuntime,
    // 把范围交给会话：Ctrl+P 循环与扩展里的 cycleModel 因此跟选择器一致。
    scopedModels: scoped as never,
    ...(sessionManager ? { sessionManager } : {}),
    ...(model ? { model: model as never } : {}),
    ...(effectiveThinking ? { thinkingLevel: effectiveThinking } : {}),
    // subagent 声明的工具集就是它的作用域；未声明则沿用 pi 的默认工具。续聊沿用文件里的记录。
    ...(subagentTools && subagentTools.length > 0 && !resumeFile ? { tools: subagentTools } : {}),
  })
  const session = created.session

  if (options.uiContext) {
    await session.bindExtensions({
      uiContext: options.uiContext,
      mode: 'rpc',
      ...(options.abortHandler ? { abortHandler: options.abortHandler } : {}),
      onError: () => undefined,
    })
  }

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
 * 释放一个会话。
 *
 * 顺序对齐 SDK 的 runtime 语义：先中止，再释放，最后等凭据写完（OAuth 刷新可能
 * 已经花掉旧的一次性 refresh token，不等落盘会丢登录）。
 *
 * 心跳文件是最后一件事：SDK 的 `session.dispose()` 不会发 `session_shutdown`，
 * 而心跳扩展靠那个事件删文件。直接放着会让会话在会话模块里以「运行中」挂到
 * 60 秒超时，因此这里只删本进程写下的那一个心跳文件（pid 匹配才算）。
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
