import { useEffect, useMemo, useRef } from 'react'
import { TrajectoryViewer } from 'pi-agent-trajectory-viewer'
import { usePiNav } from '../../pi-nav'
import { useSessionsController } from '../sessions/sessions-context'
import { sessionTitle } from '../sessions/lib/format'
import { RefreshIcon } from '../sessions/components/Icons'
import type { SessionRow } from '../sessions/api'
import type { SessionsListing } from '../sessions/hooks/useSessions'
import { FactsPanel } from '../chat/facts-panel'
import { useChatController } from '../chat/chat-context'
import { parseTranscript } from './parse'
import { EmptyHint, ThreadHeader, useRevision, type AnyParsed } from './shared'
import { useThreadScroll } from './useThreadScroll'
import { useTranscriptStream } from './transcript-stream'
import { setCachedTrajectory, trajectoryStats, useTrajectory } from './useTrajectory'
import type { Turn } from 'pi-agent-trajectory-viewer'

/** viewer 要的四样东西。文件模式的 rows/diagnostics 为空：索引已经定了分支，不需要 diagnostic 视图。 */
type ViewerData = { ok: true; value: { turns: unknown[]; rows: unknown[]; diagnostics: unknown[]; header: Record<string, unknown>; stats: { turns: number; tools: number; messages: number } } }
type Loaded =
  | { status: 'idle' | 'indexing' }
  | { status: 'loading' }
  | { status: 'ready'; parsed: ViewerData; forId: string }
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

  // 文件模式：索引先行，尾端优先分页，增量 parse。流模式不走它。
  const { state: file, retry: load } = useTrajectory(api, root, sessionId, !streamMode)
  const loaded: Loaded =
    file.status === 'loading' || file.status === 'done' ? { status: 'ready', parsed: { ok: true, value: { turns: file.turns, rows: [], diagnostics: [], header: {}, stats: trajectoryStats(file.turns) } }, forId: sessionId }
    : file.status === 'error' ? { status: 'error', message: file.message }
    : { status: 'idle' }

  /**
   * 展示的文本：流模式用事件流的（首帧全量，追加 500ms 一批），否则读文件。
   * 流模式不需要 load：首帧就是订阅时刻的完整快照，比文件还新。
   */
  const streamParsed = useMemo(
    () => (streamText !== null ? parseTranscript(streamText) : null),
    [streamText],
  )
  useEffect(() => {
    if (streamMode && streamParsed?.ok) {
      setCachedTrajectory({
        sessionId,
        root: root ?? '',
        turns: streamParsed.value.turns as Turn[],
        done: true,
      })
    }
  }, [streamMode, streamParsed, sessionId, root])

  // 只依赖会话 id：列表轮询会换 row 对象引用，跟着重拉没有意义。
  // 流模式不拉文件；从流模式回切（运行时被释放）时 root 依赖不变，靠下面的模式判断补拉。
  useEffect(() => {
    if (!streamMode) load()
  }, [load, streamMode])

  // 文件在别的进程里增长（CLI 正在跑）：size 变了就重读，跟得上进度。流模式
  // 不读文件，由事件流自己跟；刚从流模式回切时的 size 变化才触发重拉。
  // 初次拿到 row（size 从 undefined 变成有值）不算增长：useTrajectory 自己会加载。
  const size = row?.size
  const sizeRef = useRef(size)
  const streamModeRef = useRef(streamMode)
  useEffect(() => {
    const wasStreaming = streamModeRef.current
    streamModeRef.current = streamMode
    if (streamMode) return
    const grew = sizeRef.current !== undefined && sizeRef.current !== size
    sizeRef.current = size
    if (wasStreaming || grew) load()
  }, [size, streamMode, load])

  const parsed = (streamMode && streamParsed ? streamParsed : loaded.status === 'ready' ? loaded.parsed : null) as AnyParsed | null && streamParsed ? streamParsed : loaded.status === 'ready' ? loaded.parsed : null
  const revision = useRevision(parsed)
  const ready = parsed?.ok === true
  const { bodyRef } = useThreadScroll(revision, parsed, ready)

  const cwd = row?.cwd ?? ''
  const stats = parsed?.ok ? parsed.value.stats : null
  const isCurrentChat = active?.sessionId === sessionId
  const trajectoryLoaded = streamMode ? streamParsed?.ok === true : file.status === 'done'
  const canContinue = isCurrentChat || ((row ? row.capabilities.canContinue : true) && trajectoryLoaded)
  // e2e 读这个判断数据层是否 done。
  if (typeof window !== 'undefined') (window as unknown as { __traj?: unknown }).__traj = { file: file.status }

  return (
    <div className="pichat pichat-workspace">
      <ThreadHeader
        title={row ? sessionTitle(row) : '会话'}
        cwd={cwd}
        facts={<FactsPanel sessionId={sessionId} tick={streamMode ? chatFactsTick + frameTick : chatFactsTick} />}
        actions={
          <>
            <button
              type="button"
              className="pichat-button is-sm"
              disabled={!canContinue}
              title={!trajectoryLoaded ? '等待轨迹加载完成后可继续会话' : undefined}
              onClick={() => toChat(sessionId)}
            >
              {isCurrentChat ? '回到对话' : '继续会话'}
            </button>
            <button type="button" className="rail-toggle" title="重新读取会话" onClick={load}>
              <RefreshIcon />
            </button>
          </>
        }
      />
      <div className="pichat-thread" ref={bodyRef}>
        {parsed?.ok && (parsed.value.turns.length > 0 || file.status === 'loading') ? (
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
        ) : file.status === 'indexing' ? (
          <div className="pichat-center">
            <p>读取会话索引…</p>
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
