import { Agent, createOpenAICompatibleStreamFn, type AgentEvent } from '../core/index.ts'
import { archiveSvgToolResults, createBrowserTools } from '../tools/index.ts'
import type { AssistantModelConfig } from '../types.ts'
import type { MessageEndpoint } from './protocol.ts'
import { createRemoteDomBridge } from './rpc-bridge.ts'

export type WorkerControlMessage =
  | { type: 'configure'; config: AssistantModelConfig; systemPrompt: string }
  | { type: 'prompt'; text: string }
  | { type: 'steer'; text: string }
  | { type: 'abort' }
  | { type: 'reset' }
  | { type: 'confirm_res'; id: string; allow: boolean; reason?: string }

export type WorkerOutMessage =
  | { type: 'agent_event'; event: AgentEvent }
  | { type: 'confirm_req'; id: string; toolName: string; args: Record<string, unknown> }
  | { type: 'prompt_done' }
  | { type: 'prompt_error'; error: string }

const scope = self as unknown as MessageEndpoint

const remoteBridge = createRemoteDomBridge(scope)
const tools = createBrowserTools(remoteBridge)

const pendingConfirms = new Map<
  string,
  (decision: { allow: true } | { allow: false; reason: string }) => void
>()

let currentConfig: AssistantModelConfig = {
  baseUrl: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
}

const agent = new Agent({
  systemPrompt: '',
  tools,
  streamFn: createOpenAICompatibleStreamFn(currentConfig),
  batchIntervalMs: 33,
  transformContext: (messages) => archiveSvgToolResults(messages, 2),
  beforeToolCall: async ({ toolCall, tool }) => {
    if (!tool.requiresConfirm) return { allow: true }
    const id = toolCall.id
    return new Promise((resolve) => {
      pendingConfirms.set(id, resolve)
      const msg: WorkerOutMessage = {
        type: 'confirm_req',
        id,
        toolName: toolCall.name,
        args: toolCall.args,
      }
      scope.postMessage(msg)
    })
  },
})

agent.subscribe((event) => {
  const msg: WorkerOutMessage = { type: 'agent_event', event }
  scope.postMessage(msg)
})

scope.addEventListener('message', (ev: MessageEvent) => {
  const msg = ev.data as WorkerControlMessage | undefined
  if (!msg || !('type' in msg)) return

  switch (msg.type) {
    case 'configure': {
      currentConfig = msg.config
      agent.setSystemPrompt(msg.systemPrompt)
      agent.setStreamFn(createOpenAICompatibleStreamFn(currentConfig))
      break
    }
    case 'prompt': {
      void agent
        .prompt(msg.text)
        .then(() => {
          scope.postMessage({ type: 'prompt_done' } satisfies WorkerOutMessage)
        })
        .catch((err: unknown) => {
          scope.postMessage({
            type: 'prompt_error',
            error: err instanceof Error ? err.message : String(err),
          } satisfies WorkerOutMessage)
        })
      break
    }
    case 'steer': {
      agent.steer(msg.text)
      break
    }
    case 'abort': {
      agent.abort()
      for (const [, resolve] of pendingConfirms) {
        resolve({ allow: false, reason: '用户已中止当前会话' })
      }
      pendingConfirms.clear()
      break
    }
    case 'reset': {
      agent.reset()
      break
    }
    case 'confirm_res': {
      const resolve = pendingConfirms.get(msg.id)
      if (!resolve) break
      pendingConfirms.delete(msg.id)
      if (msg.allow) {
        resolve({ allow: true })
      } else {
        resolve({ allow: false, reason: msg.reason ?? '用户取消了该操作' })
      }
      break
    }
  }
})
