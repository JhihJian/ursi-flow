import { ToolBridgeError, type DomBridge, type ToolErrorCode } from '../tools/types.ts'
import type { DomBridgeMethod, MessageEndpoint, ToolRpcRequest, ToolRpcResponse } from './protocol.ts'

/**
 * Worker 侧使用的远程 DomBridge 代理：通过 MessageEndpoint 与主线程通信。
 * 同时兼容真实 Web Worker 与内存 MessageChannel（用于集成测试）。
 */
export function createRemoteDomBridge(
  endpoint: MessageEndpoint,
  timeoutMs = 10000,
): DomBridge {
  let reqSeq = 0
  const pending = new Map<
    string,
    {
      resolve: (val: unknown) => void
      reject: (err: Error) => void
      timer: ReturnType<typeof setTimeout>
    }
  >()

  const onMessage = (event: MessageEvent) => {
    const data = event.data as ToolRpcResponse | undefined
    if (!data || data.type !== 'tool_res') return
    const entry = pending.get(data.requestId)
    if (!entry) return
    pending.delete(data.requestId)
    clearTimeout(entry.timer)

    if (data.ok) {
      entry.resolve(data.result)
    } else if (data.errorCode) {
      entry.reject(
        new ToolBridgeError(
          data.errorCode as ToolErrorCode,
          data.errorMessage ?? data.errorCode,
        ),
      )
    } else {
      entry.reject(new Error(data.errorMessage ?? 'RPC 调用失败'))
    }
  }

  endpoint.addEventListener('message', onMessage)

  const call = <T>(method: DomBridgeMethod, ...args: unknown[]): Promise<T> => {
    reqSeq += 1
    const requestId = `rpc_${reqSeq}`

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId)
        reject(new ToolBridgeError('TIMEOUT', `工具调用 ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)

      pending.set(requestId, {
        resolve: resolve as (val: unknown) => void,
        reject,
        timer,
      })

      const req: ToolRpcRequest = {
        type: 'tool_req',
        requestId,
        method,
        args,
      }
      endpoint.postMessage(req)
    })
  }

  return {
    snapshot: (opts) => call('snapshot', opts),
    find: (opts) => call('find', opts),
    read: (ref) => call('read', ref),
    fill: (ref, value) => call('fill', ref, value),
    click: (ref) => call('click', ref),
    scroll: (opts) => call('scroll', opts),
    wait: (opts) => call('wait', opts),
    dispatch: (action, args) => call('dispatch', action, args),
    presentSvg: (opts) => call('presentSvg', opts),
    dispose: () => {
      endpoint.removeEventListener('message', onMessage)
      for (const [, entry] of pending) {
        clearTimeout(entry.timer)
        entry.reject(new Error('RemoteDomBridge 已销毁'))
      }
      pending.clear()
    },
  }
}

/**
 * 主线程侧挂载器：接收 Worker 的工具 RPC 请求并调度本地 DomBridge 执行。
 */
export function attachDomBridgeHost(
  endpoint: MessageEndpoint,
  bridge: DomBridge,
): () => void {
  const onMessage = (event: MessageEvent) => {
    const data = event.data as ToolRpcRequest | undefined
    if (!data || data.type !== 'tool_req') return

    const fn = bridge[data.method] as (...args: unknown[]) => Promise<unknown>
    Promise.resolve()
      .then(() => fn(...data.args))
      .then((result) => {
        const res: ToolRpcResponse = {
          type: 'tool_res',
          requestId: data.requestId,
          ok: true,
          result,
        }
        endpoint.postMessage(res)
      })
      .catch((err: unknown) => {
        const res: ToolRpcResponse = {
          type: 'tool_res',
          requestId: data.requestId,
          ok: false,
          ...(err instanceof ToolBridgeError ? { errorCode: err.code } : {}),
          errorMessage: err instanceof Error ? err.message : String(err),
        }
        endpoint.postMessage(res)
      })
  }

  endpoint.addEventListener('message', onMessage)
  return () => {
    endpoint.removeEventListener('message', onMessage)
  }
}
