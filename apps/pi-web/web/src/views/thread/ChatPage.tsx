import { useMemo, useRef } from 'react'
import { TrajectoryViewer } from 'pi-agent-trajectory-viewer'
import { usePi } from '../../pi-context'
import { usePiNav } from '../../pi-nav'
import { useSessionsController } from '../sessions/sessions-context'
import { sessionTitle } from '../sessions/lib/format'
import { Composer, type ComposerHandle } from '../../composer'
import { FactsPanel } from '../chat/facts-panel'
import { useChatController } from '../chat/chat-context'
import { firstUserText, parseTranscript } from './parse'
import { EmptyHint, ThreadHeader, UiRequestPanel, useRevision } from './shared'
import { useThreadScroll } from './useThreadScroll'

/**
 * 对话页：当前这一条会话的流式状态与输入框。`sessionId` 为空是空对话页，
 * 发首条消息才建会话，建完原地填上 id，不换页、不重挂输入框。
 *
 * 轨迹内容只来自事件流里的权威 transcript；会话流首帧是完整快照，装配期间的输出不会漏。
 */
export function ChatPage({ sessionId }: { sessionId: string | null }) {
  const { cwd: navCwd } = usePiNav()
  const { home } = usePi()
  const { listing } = useSessionsController()
  const chat = useChatController()
  const { active } = chat

  const row = useMemo(
    () => (sessionId === null ? null : (listing?.sessions.find((item) => item.id === sessionId) ?? null)),
    [listing, sessionId],
  )
  const live = sessionId !== null && active?.sessionId === sessionId

  const parsed = useMemo(() => (live ? parseTranscript(chat.transcript) : null), [live, chat.transcript])
  const revision = useRevision(parsed?.ok ? parsed : null)
  const { bodyRef } = useThreadScroll(revision, chat.transcript, parsed?.ok === true)

  const composerRef = useRef<ComposerHandle | null>(null)
  async function stop() {
    const recalled = await chat.abort()
    if (!recalled) return
    composerRef.current?.putBack(recalled)
  }

  // 标题：列表行有首条消息可退；刚建的对话还没落盘，从流式 transcript 里取首条用户消息。
  const title = row
    ? sessionTitle(row)
    : (active?.name ?? firstUserText(parsed) ?? (sessionId ? (active?.sessionId.slice(0, 12) ?? '会话') : '新对话'))
  const cwd = row?.cwd ?? active?.cwd ?? (sessionId ? '' : (navCwd ?? ''))

  return (
    <div className="pichat pichat-workspace">
      <ThreadHeader
        title={title}
        cwd={
          sessionId === null && !cwd
            ? home
              ? `${home.name} · 点左侧一个目录`
              : '未选 pi home'
            : cwd
        }
        state={
          live && active ? (
            <span className={`pichat-bar-meta pichat-state is-${active.state}`}>
              {active.state === 'running' ? '运行中' : active.state === 'error' ? '出错' : '空闲'}
            </span>
          ) : null
        }
        actions={
          chat.streaming ? (
            <button type="button" className="pichat-button is-sm" onClick={() => void stop()}>
              停止
            </button>
          ) : null
        }
      />

      {sessionId !== null ? <FactsPanel sessionId={sessionId} tick={chat.factsTick} /> : null}

      {chat.error ? (
        <div className="pichat-banner is-error" onClick={chat.clearError} title="点击关闭">
          {chat.error}
        </div>
      ) : null}
      {chat.connectionLost ? (
        <div className="pichat-banner">
          <span>事件流断开，正在重连；重连后会补回这段输出。</span>
        </div>
      ) : null}
      {chat.retry ? (
        <div className="pichat-banner">
          <span>
            正在重试（{chat.retry.attempt}/{chat.retry.maxAttempts}）：{chat.retry.message}
          </span>
        </div>
      ) : null}
      {chat.compacting ? <div className="pichat-banner">正在压缩上下文…</div> : null}
      {chat.optionsError ? <div className="pichat-banner is-error">{chat.optionsError}</div> : null}
      {chat.notice ? (
        <div className="pichat-banner">
          <span>{chat.notice.message}</span>
          <button type="button" className="pichat-link" onClick={chat.clearNotice}>
            知道了
          </button>
        </div>
      ) : null}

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
        ) : sessionId === null ? (
          <EmptyHint row={null} stats={null}>
            <p>{cwd ? `工作目录 ${cwd}` : '在左侧点一个目录，或者点一条会话。'}</p>
            <p className="pichat-hint">模型与思考级别在输入框下方选择，发出第一条消息即建会话。</p>
          </EmptyHint>
        ) : (
          <EmptyHint row={row} stats={null}>
            <p>{live ? '发一条消息开始这段对话。' : '正在装配运行时…'}</p>
          </EmptyHint>
        )}

        {chat.thinking ? (
          <div className="pichat-streaming is-thinking">
            <div className="pichat-streaming-head">
              <span className="pichat-streaming-tag">思考</span>
            </div>
            <pre className="pichat-streaming-body">{chat.thinking}</pre>
          </div>
        ) : null}

        {chat.partial ? (
          <div className="pichat-streaming">
            <div className="pichat-streaming-head">
              <span className="pichat-streaming-tag">正在输出</span>
              <span>{active?.model ?? '默认模型'}</span>
            </div>
            <pre className="pichat-streaming-body">{chat.partial}</pre>
          </div>
        ) : null}

        {chat.runningTools.length > 0 ? (
          <ul className="pichat-tools">
            {chat.runningTools.map((tool) => (
              <li key={tool.id} className="pichat-tool">
                <span className="pichat-tool-name">{tool.name}</span>
                <span className="pichat-hint">正在执行…</span>
              </li>
            ))}
          </ul>
        ) : null}

        {chat.pending > 0 ? <div className="pichat-pending">排队中：{chat.pending} 条</div> : null}
      </div>

      {live && chat.uiRequests[0] ? <UiRequestPanel uiRequests={chat.uiRequests} answer={chat.answer} /> : null}

      {/* 不按会话建键：从空对话页到建完对话，输入框是同一个，用户正在打的字不丢。 */}
      <Composer ref={composerRef} sessionId={sessionId} />
    </div>
  )
}
