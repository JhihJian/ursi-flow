/**
 * 终端通道契约：浏览器里的终端面板与 PTY 宿主之间只说这一套帧。
 *
 * 一条通道 = 一个 WebSocket。服务端向下发两类东西：二进制帧是 PTY 原始输出（不经 JSON、
 * 不解码），文本帧是 JSON 控制事件；客户端向上只发 JSON 控制帧（输入与尺寸）。
 * 之所以把二进制留给输出、把 JSON 留给控制，是因为输出是高频热路，任何包装都是白付的
 * 编解码与拷贝。
 *
 * 这里只有类型与纯函数：没有 WebSocket、没有 xterm、没有 Node 与 DOM。前端与 Node 服务端
 * 引同一份协议，Rust 侧按同一份 schema 手写解析，靠下面的测试向量对齐。
 */

/** 尺寸下限：小于这个值 PTY 自己不工作，也没有可读意义。 */
export const MIN_DIMENSION = 2
/** 尺寸上限：与服务端解析、xterm 的可用范围一致，挡住明显错误的入参。 */
export const MAX_DIMENSION = 500
/** 单帧输入文本上限：超过就分片，避免一次 send 打爆对端读取缓冲。 */
export const MAX_INPUT_CHUNK = 8192

export interface TerminalSize {
  cols: number
  rows: number
}

/** 客户端 → 服务端。 */
export type ControlFrame =
  | { type: 'input'; data: string }
  | ({ type: 'resize' } & TerminalSize)

/** 服务端 → 客户端。二进制帧承载输出，文本帧承载下面这些事件。 */
export type EventFrame =
  | { type: 'meta'; sessionId: string; tmuxSession?: string | null; cwd?: string }
  | { type: 'error'; message: string }
  | { type: 'closed'; message: string }

/**
 * 尺寸夹取：非有限值退回 fallback，其余夹到 [MIN_DIMENSION, MAX_DIMENSION] 并取整。
 * 服务端解析 query 与客户端读终端实测尺寸都走它，两边不会算出不同的列行。
 */
export function clampDimension(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(MIN_DIMENSION, Math.min(MAX_DIMENSION, Math.floor(value)))
}

export function normalizeSize(size: Partial<TerminalSize>, fallback: TerminalSize): TerminalSize {
  return {
    cols: clampDimension(Number(size.cols), fallback.cols),
    rows: clampDimension(Number(size.rows), fallback.rows),
  }
}

/** 把一段输入按 MAX_INPUT_CHUNK 切成多个 input 帧。空串返回空数组。 */
export function inputFrames(data: string): ControlFrame[] {
  if (!data) return []
  const frames: ControlFrame[] = []
  for (let offset = 0; offset < data.length; offset += MAX_INPUT_CHUNK) {
    frames.push({ type: 'input', data: data.slice(offset, offset + MAX_INPUT_CHUNK) })
  }
  return frames
}

export function resizeFrame(size: TerminalSize): ControlFrame {
  return { type: 'resize', cols: size.cols, rows: size.rows }
}

/**
 * 解析一帧文本帧。服务端用它读客户端来的控制帧，客户端用它读服务端来的事件帧；
 * 两边都不认识的形状一律返回 null（协议只会扩展，不会让旧实现崩掉）。
 */
export function parseControlFrame(raw: string): ControlFrame | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.type === 'input' && typeof record.data === 'string') {
    return { type: 'input', data: record.data }
  }
  if (record.type === 'resize') {
    const cols = Number(record.cols)
    const rows = Number(record.rows)
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) return null
    return { type: 'resize', cols: Math.floor(cols), rows: Math.floor(rows) }
  }
  return null
}

export function parseEventFrame(raw: string): EventFrame | null {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!value || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.type === 'meta' && typeof record.sessionId === 'string') {
    return {
      type: 'meta',
      sessionId: record.sessionId,
      tmuxSession: typeof record.tmuxSession === 'string' ? record.tmuxSession : null,
      cwd: typeof record.cwd === 'string' ? record.cwd : '',
    }
  }
  if (record.type === 'error' || record.type === 'closed') {
    return { type: record.type, message: typeof record.message === 'string' ? record.message : '' }
  }
  return null
}
