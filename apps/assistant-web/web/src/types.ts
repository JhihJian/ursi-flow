import type { StreamFn } from './core/types.ts'
import type { DispatchHandler } from './tools/types.ts'

export interface AssistantModelConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export interface ModuleSkill {
  id: string
  title: string
  content: string
}

export interface ModuleCapability {
  moduleId: string
  /** 匹配工作区 Selection.kind 的前缀，如 'kb.' */
  selectionKindPrefix?: string
  skills: ModuleSkill[]
  dispatchers?: Record<string, DispatchHandler>
}

export interface AssistantModuleOptions {
  storageKey?: string
  capabilities?: ModuleCapability[]
  /** 测试或自定义传输时可注入；缺省走内置 OpenAI Compatible fetch SSE */
  streamFnFactory?: (config: AssistantModelConfig) => StreamFn
  /** 默认 true：优先在 Web Worker 中运行 Agent 循环 */
  useWorker?: boolean
}

export interface PendingConfirm {
  id: string
  toolName: string
  args: Record<string, unknown>
}
