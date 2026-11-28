import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TrajectoryViewer } from 'pi-agent-trajectory-viewer'
import { usePiNav } from '../../pi-nav'
import { errorText, useSessionsController } from '../sessions/sessions-context'
import { sessionTitle } from '../sessions/lib/format'
import { RefreshIcon } from '../sessions/components/Icons'
import type { SessionRow } from '../sessions/api'
import type { SessionsListing } from '../sessions/hooks/useSessions'
import { FactsPanel } from '../chat/facts-panel'
import { useChatController } from '../chat/chat-context'
import { parseTranscript } from './parse'
import { EmptyHint, ThreadHeader, useRevision } from './shared'
import { useThreadScroll } from './useThreadScroll'
import { useTranscriptStream } from './transcript-stream'

type Loaded =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; parsed: ReturnType<typeof parseTranscript>; forId: string }
  | { status: 'error'; message: string }

/**
 * 本进程运行着的对话运行时：轨迹页订阅它的事件流拿增量，不再整份重拉 trajectory。
 * 只认 kind 为 chat 的本地运行时：一次性任务的运行时没有事件流，订阅只会 404。
 */
function isLocalChatRuntime(row: SessionRow | null): boolean {
  return row?.kind === 'chat' && row.runtimes.some((fact) => fact.origin === 'local')
}

function useRow(listing: SessionsListing | null, sessionId: string): SessionRow | null {
  return useMemo(() => listing?.sessions.find((item) => item.id === sessionId) ?? null, [listing, sessionId])
}

/**
 * 轨迹页：只读看一条会话的历史。不装配运行时，直接读文件。
 * 「续接」才进对话页；本进程已经开着这条会话时直接切过去，不重复装配。
 */
export function TrajectoryPage({ sessionId }: { sessionId: string }) {
  const { setCwd, toChat } = usePiNav()
  const { root, listing, api } = useSessionsController()
  const { active, factsTick: chatFactsTick, api: chatClient } = useChatController()
  const row = useRow(listing, sessionId)
  // 会话的 cwd 就是「+ 新对话」的默认目录：从这条会话点新对话时不用再选。
  useEffect(() => {
    if (row) setCwd(row.cwd)
  }, [row, setCwd])

  // 流模式判据只有一条：本进程开着它的对话运行时。集合流把 runtimes 与 kind
  // 推过来，装配与释放都在几秒内驱动模式切换；订阅只读，不装配任何东西。
  const streamMode = isLocalChatRuntime(row)
  const streamUrl = streamMode ? chatClient.chatStreamUrl(sessionId) : null
  const { text: streamText, frameTick } = useTranscriptStream(streamUrl)

  const [loaded, setLoaded] = useState<Loaded>({ status: 'idle' })
  // 加载序号：只有最新一次加载可以写结果，effect 重跑与手动重读的竞态都靠它收敛。
  const loadSeq = useRef(0)

  /**
   * 展示的文本：流模式用事件流的（首帧全量，追加 500ms 一批），否则读文件。
   * 流模式不需要 load：首帧就是订阅时刻的完整快照，比文件还新。
   */
  const streamParsed = useMemo(
    () => (streamText !== null ? parseTranscript(streamText) : null),
    [streamText],
  )

  const load = useCallback(() => {
    if (!root) {
      setLoaded({ status: 'idle' })
      return
    }
    const seq = ++loadSeq.current
    setLoaded({ status: 'loading' })
    void api
      .fetchSessionText(root, sessionId)
      .then((text) => {
        if (seq !== loadSeq.current) return
        setLoaded({ status: 'ready', parsed: parseTranscript(text), forId: sessionId })
      })
      .catch((failure: unknown) => {
        if (seq === loadSeq.current) setLoaded({ status: 'error', message: errorText(failure) })
      })
  }, [root, api, sessionId])

  // 只依赖会话 id：列表轮询会换 row 对象引用，跟着重拉没有意义。
  // 流模式不拉文件；从流模式回切（运行时被释放）时 root 依赖不变，靠下面的模式判断补拉。
  useEffect(() => {
    if (!streamMode) load()
  }, [load, streamMode])

  // 文件在别的进程里增长（CLI 正在跑）：size 变了就重读，跟得上进度。流模式
  // 不读文件，由事件流自己跟；刚从流模式回切时的 size 变化才触发重拉。
  const size = row?.size
  const sizeRef = useRef(size)
  const streamModeRef = useRef(streamMode)
  useEffect(() => {
    const wasStreaming = streamModeRef.current
    streamModeRef.current = streamMode
    if (streamMode) return
    // 刚回切到文件模式：内容可能已经落后，无论 size 变没变都补一次。
    if (wasStreaming || sizeRef.current !== size) {
      sizeRef.current = size
      if (loaded.status !== 'loading') load()
    }
  }, [size, streamMode, loaded.status, load])

  const parsed = streamMode && streamParsed ? streamParsed : loaded.status === 'ready' ? loaded.parsed : null
  const revision = useRevision(parsed)
  const ready = parsed?.ok === true
  const { bodyRef } = useThreadScroll(revision, parsed, ready)

  const cwd = row?.cwd ?? ''
  const stats = parsed?.ok ? parsed.value.stats : null

  return (
    <div className="pichat pichat-workspace">
      <ThreadHeader
        title={row ? sessionTitle(row) : '会话'}
        cwd={cwd}
        actions={
          <>
            <button type="button" className="pichat-button is-sm" onClick={() => toChat(sessionId)}>
              {active?.sessionId === sessionId ? '回到对话' : '续接'}
            </button>
            <button type="button" className="rail-toggle" title="重新读取会话" onClick={load}>
              <RefreshIcon />
            </button>
          </>
        }
      />
      <FactsPanel sessionId={sessionId} tick={streamMode ? chatFactsTick + frameTick : chatFactsTick} />
      <div className="pichat-thread" ref={bodyRef}>
        {parsed?.ok ? (
          <TrajectoryViewer
            turns={parsed.value.turns}
            rows={parsed.value.rows}
            diagnostics={parsed.value.diagnostics}
            sessionRevision={revision}
          />
        ) : parsed && !parsed.ok ? (
          <div className="pichat-center">
            <p className="pichat-error">解析会话内容失败：{parsed.message}</p>
          </div>
        ) : streamMode && streamText === null ? (
          <div className="pichat-center">
            <p>连接会话流…</p>
          </div>
        ) : loaded.status === 'loading' ? (
          <div className="pichat-center">
            <p>读取会话…</p>
          </div>
        ) : loaded.status === 'error' ? (
          <div className="pichat-center">
            <p className="pichat-error">{loaded.message}</p>
          </div>
        ) : (
          <EmptyHint row={row} stats={stats} />
        )}
      </div>
    </div>
  )
}
