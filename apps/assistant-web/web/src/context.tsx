import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useOptionalWorkspace } from '@ursi/workspace-shell'
import {
  Agent,
  createOpenAICompatibleStreamFn,
  type AgentEvent,
  type AgentMessage,
  type StreamFn,
} from './core/index.ts'
import {
  createBrowserTools,
  createDomBridge,
  createSvgGallery,
  archiveSvgToolResults,
  type DispatchHandler,
  type SvgArtifactVersion,
  type SvgGallery,
} from './tools/index.ts'
import type {
  AssistantModelConfig,
  ModuleCapability,
  ModuleSkill,
  PendingConfirm,
} from './types.ts'
import type { WorkerControlMessage, WorkerOutMessage } from './worker/agent-worker.ts'
import { attachDomBridgeHost, type MessageEndpoint } from './worker/index.ts'

const DEFAULT_CONFIG: AssistantModelConfig = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
}

function loadConfig(storageKey: string): AssistantModelConfig {
  try {
    const raw = window.localStorage.getItem(`${storageKey}.config`)
    if (!raw) return DEFAULT_CONFIG
    const parsed = JSON.parse(raw) as Partial<AssistantModelConfig>
    return {
      baseUrl: parsed.baseUrl || DEFAULT_CONFIG.baseUrl,
      apiKey: parsed.apiKey ?? '',
      model: parsed.model || DEFAULT_CONFIG.model,
    }
  } catch {
    return DEFAULT_CONFIG
  }
}

function saveConfig(storageKey: string, config: AssistantModelConfig): void {
  try {
    window.localStorage.setItem(`${storageKey}.config`, JSON.stringify(config))
  } catch {
    // 忽略本地存储配额或隐私模式异常
  }
}

function buildSystemPrompt(
  activeModuleId: string | null,
  skills: ModuleSkill[],
  selectionSummary: string | null,
): string {
  const parts = [
    '你是工作台浏览器端日常助理。你可以通过内置浏览器工具（snapshot、find、read、fill、click、scroll、wait、dispatch）感知并协助用户操作当前网页；需要展示流程图、架构图或示意图时，用 present_svg 工具生成并展示 SVG 图形。',
    '规则：填写表单时优先使用 snapshot 定位控件再用 fill 预填；除非用户明确要求提交，否则预填完成后提示用户核对。',
    '规则：用 present_svg 展示图形时必须为每个图形指定稳定 id；用户要求修改图形时，保持同一 id 全量重新提交修正后的 SVG，界面会自动替换并保留历史版本。',
  ]
  if (activeModuleId) {
    parts.push(`当前激活模块：${activeModuleId}`)
  }
  if (selectionSummary) {
    parts.push(`当前选中上下文：${selectionSummary}`)
  }
  if (skills.length > 0) {
    parts.push('当前模块已加载技能规范：')
    for (const s of skills) {
      parts.push(`### ${s.title}\n${s.content}`)
    }
  }
  return parts.join('\n\n')
}

export interface AssistantContextValue {
  config: AssistantModelConfig
  updateConfig: (next: AssistantModelConfig) => void
  activeModuleId: string | null
  setActiveModuleId: (id: string | null) => void
  loadedSkills: ModuleSkill[]
  messages: AgentMessage[]
  streamingText: string
  streamingThinking: string
  isStreaming: boolean
  error: string | null
  pendingConfirm: PendingConfirm | null
  svgArtifacts: Record<string, SvgArtifactVersion[]>
  sendPrompt: (text: string) => Promise<void>
  steer: (text: string) => void
  abort: () => void
  reset: () => void
  resolveConfirm: (allow: boolean) => void
}

const AssistantContext = createContext<AssistantContextValue | null>(null)

export function useAssistant(): AssistantContextValue {
  const val = useContext(AssistantContext)
  if (!val) throw new Error('useAssistant 必须在 AssistantProvider 内使用')
  return val
}

export interface AssistantProviderProps {
  children: ReactNode
  storageKey?: string
  capabilities?: ModuleCapability[]
  streamFnFactory?: (config: AssistantModelConfig) => StreamFn
  useWorker?: boolean
}

export function AssistantProvider({
  children,
  storageKey = 'ursi.assistant',
  capabilities = [],
  streamFnFactory,
  useWorker = true,
}: AssistantProviderProps) {
  const workspace = useOptionalWorkspace()
  const [config, setConfig] = useState<AssistantModelConfig>(() => loadConfig(storageKey))
  const [manualModuleId, setManualModuleId] = useState<string | null>(
    capabilities[0]?.moduleId ?? null,
  )
  const [messages, setMessages] = useState<AgentMessage[]>([])
  const [streamingText, setStreamingText] = useState('')
  const [streamingThinking, setStreamingThinking] = useState('')
  const [isStreaming, setIsStreaming] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null)
  const [svgArtifacts, setSvgArtifacts] = useState<Record<string, SvgArtifactVersion[]>>({})

  const svgGalleryRef = useRef<SvgGallery>(createSvgGallery())

  // 图形版本库变化时同步为 React 状态；消息流与工具结果里只保存图形引用，内容从版本库取。
  useEffect(() => {
    const gallery = svgGalleryRef.current
    return gallery.subscribe(() => {
      const snapshot: Record<string, SvgArtifactVersion[]> = {}
      for (const entry of gallery.list()) {
        snapshot[entry.artifactId] = gallery.get(entry.artifactId)
      }
      setSvgArtifacts(snapshot)
    })
  }, [])

  const inferredModuleId = useMemo(() => {
    const kind = workspace?.selection?.kind
    if (!kind) return null
    const matched = capabilities.find(
      (c) => c.selectionKindPrefix && kind.startsWith(c.selectionKindPrefix),
    )
    return matched?.moduleId ?? null
  }, [workspace?.selection?.kind, capabilities])

  const activeModuleId = inferredModuleId ?? manualModuleId

  const activeCap = useMemo(
    () => capabilities.find((c) => c.moduleId === activeModuleId) ?? null,
    [capabilities, activeModuleId],
  )

  const loadedSkills = activeCap?.skills ?? []

  const dispatchersRef = useRef<Record<string, DispatchHandler>>({})
  useEffect(() => {
    const next: Record<string, DispatchHandler> = {}
    if (activeCap?.dispatchers) {
      Object.assign(next, activeCap.dispatchers)
    }
    dispatchersRef.current = next
  }, [activeCap])

  const systemPrompt = useMemo(() => {
    const sel = workspace?.selection
    const selSummary = sel ? `${sel.kind}:${sel.id}${sel.label ? ` (${sel.label})` : ''}` : null
    return buildSystemPrompt(activeModuleId, loadedSkills, selSummary)
  }, [activeModuleId, loadedSkills, workspace?.selection])

  const workerRef = useRef<Worker | null>(null)
  const directAgentRef = useRef<Agent | null>(null)
  const directConfirmResolvers = useRef(
    new Map<string, (decision: { allow: true } | { allow: false; reason: string }) => void>(),
  )

  const handleAgentEvent = useCallback((event: AgentEvent) => {
    switch (event.type) {
      case 'agent_start':
        setIsStreaming(true)
        setError(null)
        setStreamingText('')
        setStreamingThinking('')
        break
      case 'delta_batch':
        if (event.text) setStreamingText((prev) => prev + event.text)
        if (event.thinking) setStreamingThinking((prev) => prev + event.thinking)
        break
      case 'message_end':
        setStreamingText('')
        setStreamingThinking('')
        setMessages((prev) => [...prev, event.message])
        break
      case 'tool_end':
        setMessages((prev) => [
          ...prev,
          {
            role: 'toolResult',
            toolCallId: event.toolCall.id,
            toolName: event.toolCall.name,
            content: event.result,
            isError: event.isError,
            timestamp: Date.now(),
          },
        ])
        break
      case 'error':
        setError(event.error)
        break
      case 'agent_end':
        setIsStreaming(false)
        setStreamingText('')
        setStreamingThinking('')
        setMessages(event.messages)
        break
    }
  }, [])

  // 初始化运行时（真实浏览器优先使用 Web Worker，单测或禁用时回退直连 Agent）
  useEffect(() => {
    const bridge = createDomBridge({
      svgGallery: svgGalleryRef.current,
      dispatchers: new Proxy(
        {},
        {
          get(_t, prop) {
            return typeof prop === 'string' ? dispatchersRef.current[prop] : undefined
          },
        },
      ) as Record<string, DispatchHandler>,
    })

    const canUseWorker =
      useWorker && !streamFnFactory && typeof Worker !== 'undefined'

    if (canUseWorker) {
      const worker = new Worker(new URL('./worker/agent-worker.ts', import.meta.url), {
        type: 'module',
      })
      workerRef.current = worker
      const endpoint = worker as unknown as MessageEndpoint
      const detachBridge = attachDomBridgeHost(endpoint, bridge)

      const onMsg = (ev: MessageEvent) => {
        const msg = ev.data as WorkerOutMessage | undefined
        if (!msg || !('type' in msg)) return
        if (msg.type === 'agent_event') {
          handleAgentEvent(msg.event)
        } else if (msg.type === 'confirm_req') {
          setPendingConfirm({ id: msg.id, toolName: msg.toolName, args: msg.args })
        } else if (msg.type === 'prompt_error') {
          setError(msg.error)
          setIsStreaming(false)
        }
      }

      worker.addEventListener('message', onMsg)
      return () => {
        worker.removeEventListener('message', onMsg)
        detachBridge()
        worker.terminate()
        workerRef.current = null
        bridge.dispose()
      }
    }

    const factory = streamFnFactory ?? createOpenAICompatibleStreamFn
    // 多轮修改同一图形时，上下文只保留最近 2 个版本的 SVG 全文，更早版本替换为归档占位。
    const transformContext = (messages: AgentMessage[]) =>
      archiveSvgToolResults(messages, 2)
    const agent = new Agent({
      systemPrompt,
      tools: createBrowserTools(bridge),
      streamFn: factory(config),
      batchIntervalMs: 0,
      transformContext,
      beforeToolCall: async ({ toolCall, tool }) => {
        if (!tool.requiresConfirm) return { allow: true }
        return new Promise((resolve) => {
          directConfirmResolvers.current.set(toolCall.id, resolve)
          setPendingConfirm({
            id: toolCall.id,
            toolName: toolCall.name,
            args: toolCall.args,
          })
        })
      },
    })
    const unsub = agent.subscribe(handleAgentEvent)
    directAgentRef.current = agent

    return () => {
      unsub()
      agent.abort()
      directAgentRef.current = null
      bridge.dispose()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useWorker, streamFnFactory])

  // 配置或激活模块变化时热同步到运行时
  useEffect(() => {
    if (workerRef.current) {
      const msg: WorkerControlMessage = { type: 'configure', config, systemPrompt }
      workerRef.current.postMessage(msg)
    } else if (directAgentRef.current) {
      directAgentRef.current.setSystemPrompt(systemPrompt)
      const factory = streamFnFactory ?? createOpenAICompatibleStreamFn
      directAgentRef.current.setStreamFn(factory(config))
    }
  }, [config, systemPrompt, streamFnFactory])

  const updateConfig = useCallback(
    (next: AssistantModelConfig) => {
      setConfig(next)
      saveConfig(storageKey, next)
    },
    [storageKey],
  )

  const sendPrompt = useCallback(
    async (text: string) => {
      const trimmed = text.trim()
      if (!trimmed) return
      setMessages((prev) => [...prev, { role: 'user', content: trimmed, timestamp: Date.now() }])

      if (workerRef.current) {
        const msg: WorkerControlMessage = { type: 'prompt', text: trimmed }
        workerRef.current.postMessage(msg)
        return
      }
      if (directAgentRef.current) {
        await directAgentRef.current.prompt(trimmed)
      }
    },
    [],
  )

  const steer = useCallback((text: string) => {
    if (workerRef.current) {
      workerRef.current.postMessage({ type: 'steer', text } satisfies WorkerControlMessage)
    } else {
      directAgentRef.current?.steer(text)
    }
  }, [])

  const abort = useCallback(() => {
    setPendingConfirm(null)
    if (workerRef.current) {
      workerRef.current.postMessage({ type: 'abort' } satisfies WorkerControlMessage)
    } else {
      directAgentRef.current?.abort()
    }
  }, [])

  const reset = useCallback(() => {
    setPendingConfirm(null)
    setMessages([])
    setError(null)
    setStreamingText('')
    setStreamingThinking('')
    svgGalleryRef.current.clear()
    setSvgArtifacts({})
    if (workerRef.current) {
      workerRef.current.postMessage({ type: 'reset' } satisfies WorkerControlMessage)
    } else {
      directAgentRef.current?.reset()
    }
  }, [])

  const resolveConfirm = useCallback(
    (allow: boolean) => {
      if (!pendingConfirm) return
      const { id } = pendingConfirm
      setPendingConfirm(null)
      if (workerRef.current) {
        workerRef.current.postMessage({
          type: 'confirm_res',
          id,
          allow,
        } satisfies WorkerControlMessage)
        return
      }
      const resolver = directConfirmResolvers.current.get(id)
      if (resolver) {
        directConfirmResolvers.current.delete(id)
        resolver(allow ? { allow: true } : { allow: false, reason: '用户取消了该操作' })
      }
    },
    [pendingConfirm],
  )

  const value = useMemo<AssistantContextValue>(
    () => ({
      config,
      updateConfig,
      activeModuleId,
      setActiveModuleId: setManualModuleId,
      loadedSkills,
      messages,
      streamingText,
      streamingThinking,
      isStreaming,
      error,
      pendingConfirm,
      svgArtifacts,
      sendPrompt,
      steer,
      abort,
      reset,
      resolveConfirm,
    }),
    [
      config,
      updateConfig,
      activeModuleId,
      loadedSkills,
      messages,
      streamingText,
      streamingThinking,
      isStreaming,
      error,
      pendingConfirm,
      svgArtifacts,
      sendPrompt,
      steer,
      abort,
      reset,
      resolveConfirm,
    ],
  )

  return <AssistantContext.Provider value={value}>{children}</AssistantContext.Provider>
}

export function AssistantStatus() {
  const { activeModuleId, loadedSkills, isStreaming } = useAssistant()
  return (
    <span className="ast-status" role="status">
      {isStreaming ? '思考中…' : activeModuleId ? `已挂载 ${activeModuleId} (${loadedSkills.length} 技能)` : '就绪'}
    </span>
  )
}
