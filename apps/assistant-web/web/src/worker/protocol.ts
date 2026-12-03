import type { DomBridge } from '../tools/types.ts'

export type DomBridgeMethod = Exclude<keyof DomBridge, 'dispose'>

export interface ToolRpcRequest {
  type: 'tool_req'
  requestId: string
  method: DomBridgeMethod
  args: unknown[]
}

export interface ToolRpcResponse {
  type: 'tool_res'
  requestId: string
  ok: boolean
  result?: unknown
  errorCode?: string
  errorMessage?: string
}

export interface MessageEndpoint {
  postMessage: (message: unknown) => void
  addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void
  removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void
}
