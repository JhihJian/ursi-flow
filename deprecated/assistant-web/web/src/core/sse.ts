export interface SseFrame {
  event?: string
  data: string
}

/**
 * 零依赖流式 SSE 解析器：处理跨 chunk 的 UTF-8 字节边界与 \r\n / \n 分隔。
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncIterable<SseFrame> {
  const reader = stream.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []

  const flushFrame = (): SseFrame | null => {
    if (dataLines.length === 0 && currentEvent === undefined) return null
    const frame: SseFrame = {
      ...(currentEvent !== undefined ? { event: currentEvent } : {}),
      data: dataLines.join('\n'),
    }
    currentEvent = undefined
    dataLines = []
    return frame
  }

  try {
    while (true) {
      if (signal?.aborted) break
      const { value, done } = await reader.read()
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split(/\r?\n/)
      buffer = lines.pop() ?? ''

      for (const line of lines) {
        if (line === '') {
          const frame = flushFrame()
          if (frame) yield frame
          continue
        }
        if (line.startsWith(':')) continue
        const colonIdx = line.indexOf(':')
        const field = colonIdx === -1 ? line : line.slice(0, colonIdx)
        let val = colonIdx === -1 ? '' : line.slice(colonIdx + 1)
        if (val.startsWith(' ')) val = val.slice(1)

        if (field === 'event') {
          currentEvent = val
        } else if (field === 'data') {
          dataLines.push(val)
        }
      }
    }

    buffer += decoder.decode()
    if (buffer.length > 0) {
      const rest = buffer.split(/\r?\n/)
      for (const line of rest) {
        if (line === '') {
          const frame = flushFrame()
          if (frame) yield frame
        } else if (line.startsWith('data:')) {
          let val = line.slice(5)
          if (val.startsWith(' ')) val = val.slice(1)
          dataLines.push(val)
        }
      }
    }

    const tail = flushFrame()
    if (tail) yield tail
  } finally {
    reader.releaseLock()
  }
}
