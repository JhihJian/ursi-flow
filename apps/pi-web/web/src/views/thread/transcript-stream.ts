import { useEffect, useRef, useState } from 'react'

/**
 * 轨迹页的会话流订阅：只取轨迹帧，追加帧先合并再交给页面。
 *
 * 会话事件流（GET /api/sessions/:id/events）对本进程装配过运行时的会话开放，
 * 订阅它不装配任何东西，只读。轨迹帧只有两型：全量 `transcript`（连接首帧
 * 与压缩等重写）与追加 `transcript_append`（每轮对话的新增行）。全量帧无条件
 * 重置本地文本并立即落给页面，重连后靠它纠正，不会把重放的整段追加到旧文本上。
 *
 * parsePiJsonl 只认整段文本，逐帧解析是 O(n²)：追加先并入工作文本，500ms
 * 一批再落给页面整份重解析。断流期间 EventSource 自己重连，重连成功后首帧
 * 全量，不用在这里处理 onerror；运行时被释放由集合流的实体变化驱动模式回切。
 */

/** 追加帧落给页面的合并窗口：毫秒。 */
const TRANSCRIPT_FLUSH_MS = 500

/** 纯合并：只认 transcript（整份替换）与 transcript_append（追加），未知帧原样忽略。 */
export function applyTranscriptFrame(text: string, frame: { type?: unknown; jsonl?: unknown }): string {
  const jsonl = typeof frame.jsonl === 'string' ? frame.jsonl : ''
  if (frame.type === 'transcript') return jsonl
  if (frame.type === 'transcript_append') return text + jsonl
  return text
}

export interface TranscriptStream {
  /** 流里的整段行文本；还没握上手（或没连）时为 null，页面据此走文件读取。 */
  text: string | null
  /** 轨迹落到页面的批次数：事实面板按它重拉，不逐帧打接口。 */
  frameTick: number
}

/** 订阅一条会话的轨迹帧。`streamUrl` 为 null 时不连。 */
export function useTranscriptStream(streamUrl: string | null): TranscriptStream {
  const [text, setText] = useState<string | null>(null)
  const [frameTick, setFrameTick] = useState(0)
  // 工作文本含还没落给页面的追加：合并只有这一条路径，落盘时机只是延迟。
  const mergedRef = useRef('')
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (!streamUrl) return
    setText(null)
    setFrameTick(0)
    mergedRef.current = ''
    let alive = true

    const flush = () => {
      timerRef.current = undefined
      if (!alive) return
      setText(mergedRef.current)
      setFrameTick((current) => current + 1)
    }

    const source = new EventSource(streamUrl)
    source.onmessage = (event: MessageEvent<string>) => {
      if (!alive) return
      let frame: { type?: unknown; jsonl?: unknown }
      try {
        frame = JSON.parse(event.data) as { type?: unknown; jsonl?: unknown }
      } catch {
        return
      }
      const next = applyTranscriptFrame(mergedRef.current, frame)
      if (next === mergedRef.current) return
      mergedRef.current = next
      // 全量帧立即落：它通常意味着本地文本已经不对，晚 500ms 没有意义。
      if (frame.type === 'transcript') {
        if (timerRef.current !== undefined) clearTimeout(timerRef.current)
        timerRef.current = undefined
        flush()
        return
      }
      if (timerRef.current === undefined) {
        timerRef.current = window.setTimeout(flush, TRANSCRIPT_FLUSH_MS)
      }
    }
    return () => {
      alive = false
      source.close()
      if (timerRef.current !== undefined) clearTimeout(timerRef.current)
      timerRef.current = undefined
      mergedRef.current = ''
    }
  }, [streamUrl])

  return { text, frameTick }
}
