export type ToolErrorCode =
  | 'STALE_REF'
  | 'NOT_FOUND'
  | 'UNSUPPORTED_CONTROL'
  | 'UNAUTHORIZED_ACTION'
  | 'TIMEOUT'
  | 'INVALID_ARGS'
  | 'INVALID_SVG'

export class ToolBridgeError extends Error {
  readonly code: ToolErrorCode

  constructor(code: ToolErrorCode, message: string) {
    super(message)
    this.code = code
    this.name = 'ToolBridgeError'
  }
}

export interface SnapshotOptions {
  scope?: string
  maxDepth?: number
  maxItemsPerGroup?: number
}

export interface SnapshotResult {
  version: number
  text: string
  refCount: number
}

export interface FindOptions {
  role?: string
  name?: string
  text?: string
  scope?: string
  limit?: number
}

export interface FindMatch {
  ref: string
  role: string
  name: string
  value?: string
  disabled?: boolean
}

export interface ReadResult {
  ref: string
  role: string
  name: string
  text: string
  value?: string | boolean
  options?: Array<{ value: string; label: string; selected: boolean }>
}

export interface ScrollOptions {
  ref?: string
  direction: 'up' | 'down' | 'top' | 'bottom'
}

export interface WaitOptions {
  role?: string
  name?: string
  text?: string
  idle?: boolean
  timeoutMs?: number
}

export type DispatchHandler = (
  args: Record<string, unknown>,
) => Promise<unknown> | unknown

export interface PresentSvgOptions {
  svg: string
  id?: string
  title?: string
  note?: string
}

export interface SvgArtifactVersion {
  artifactId: string
  version: number
  svg: string
  title?: string
  note?: string
  width: number | null
  height: number | null
  bytes: number
  timestamp: number
}

/** 主线程收到新版本时的通知回调，供界面层维护图形版本库。 */
export type SvgArtifactListener = (artifact: SvgArtifactVersion) => void

export interface PresentSvgResult {
  ok: true
  artifactId: string
  version: number
  width: number | null
  height: number | null
  bytes: number
  totalVersions: number
}

/** 归档裁剪所需的最小消息视图，避免 tools 包反向依赖 core。 */
export interface AgentMessageStub {
  role: string
  toolName?: string
  content: string
}

export interface DomBridge {
  snapshot: (options?: SnapshotOptions) => Promise<SnapshotResult>
  find: (options: FindOptions) => Promise<FindMatch[]>
  read: (ref: string) => Promise<ReadResult>
  fill: (ref: string, value: string | boolean) => Promise<{ ok: true; value: string | boolean }>
  click: (ref: string) => Promise<{ ok: true; message?: string }>
  scroll: (options: ScrollOptions) => Promise<{ ok: true }>
  wait: (options: WaitOptions) => Promise<{ ok: true }>
  dispatch: (action: string, args: Record<string, unknown>) => Promise<unknown>
  presentSvg: (options: PresentSvgOptions) => Promise<PresentSvgResult>
  dispose: () => void
}
