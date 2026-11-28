import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TrajectoryViewer } from 'pi-agent-trajectory-viewer'
import { usePiNav } from '../../pi-nav'
import { errorText, useSessionsController } from '../sessions/sessions-context'
import { sessionTitle } from '../sessions/lib/format'
import { RefreshIcon } from '../sessions/components/Icons'
import { FactsPanel } from '../chat/facts-panel'
import { useChatController } from '../chat/chat-context'
import { parseTranscript } from './parse'
import { EmptyHint, ThreadHeader, useRevision } from './shared'
import { useThreadScroll } from './useThreadScroll'

type Loaded =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ready'; parsed: ReturnType<typeof parseTranscript>; forId: string }
  | { status: 'error'; message: string }

/**
 * 轨迹页：只读看一条会话的历史。不装配运行时，直接读文件。
 * 「续接」才进对话页；本进程已经开着这条会话时直接切过去，不重复装配。
 */
export function TrajectoryPage({ sessionId }: { sessionId: string }) {
  const { setCwd, toChat } = usePiNav()
  const { root, listing, api } = useSessionsController()
  const { active, factsTick } = useChatController()
  const row = useMemo(
    () => listing?.sessions.find((item) => item.id === sessionId) ?? null,
    [listing, sessionId],
  )
  // 会话的 cwd 就是「+ 新对话」的默认目录：从这条会话点新对话时不用再选。
  useEffect(() => {
    if (row) setCwd(row.cwd)
  }, [row, setCwd])

  const [loaded, setLoaded] = useState<Loaded>({ status: 'idle' })
  // 加载序号：只有最新一次加载可以写结果，effect 重跑与手动重读的竞态都靠它收敛。
  const loadSeq = useRef(0)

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
  useEffect(() => {
    load()
  }, [load])

  // 文件在别的进程里增长（CLI 正在跑）：size 变了就重读，跟得上进度。
  const size = row?.size
  const sizeRef = useRef(size)
  useEffect(() => {
    if (sizeRef.current === size) return
    sizeRef.current = size
    if (loaded.status !== 'loading') load()
  }, [size, loaded.status, load])

  const parsed = loaded.status === 'ready' ? loaded.parsed : null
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
      <FactsPanel sessionId={sessionId} tick={factsTick} />
      <div className="pichat-thread" ref={bodyRef}>
        {loaded.status === 'ready' && parsed?.ok ? (
          <TrajectoryViewer
            turns={parsed.value.turns}
            rows={parsed.value.rows}
            diagnostics={parsed.value.diagnostics}
            sessionRevision={revision}
          />
        ) : loaded.status === 'loading' ? (
          <div className="pichat-center">
            <p>读取会话…</p>
          </div>
        ) : loaded.status === 'error' ? (
          <div className="pichat-center">
            <p className="pichat-error">{loaded.message}</p>
          </div>
        ) : loaded.status === 'ready' && parsed && !parsed.ok ? (
          <div className="pichat-center">
            <p className="pichat-error">解析会话内容失败：{parsed.message}</p>
          </div>
        ) : (
          <EmptyHint row={row} stats={stats} />
        )}
      </div>
    </div>
  )
}
