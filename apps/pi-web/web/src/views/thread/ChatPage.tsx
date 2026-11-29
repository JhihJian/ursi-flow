import { useEffect, useMemo, useRef } from 'react'
import { usePi } from '../../pi-context'
import { usePiNav } from '../../pi-nav'
import { useSessionsController } from '../sessions/sessions-context'
import { sessionTitle } from '../sessions/lib/format'
import { WebOriginBadge } from '../origin-badge'
import { Composer, type ComposerHandle } from '../../composer'
import { FactsPanel } from '../chat/facts-panel'
import { LiveStreamMetrics } from '../chat/LiveStreamMetrics'
import { useChatController } from '../chat/chat-context'
import { ChatReadingView } from './ChatReadingView'
import { firstUserText, parseTranscript } from './parse'
import { EmptyHint, ThreadHeader, UiRequestPanel, useRevision, type AnyParsed } from './shared'
import { useThreadScroll } from './useThreadScroll'
import { useTranscriptStream } from './transcript-stream'
import {
  appendTurns,
  getCachedTrajectory,
  setCachedTrajectory,
  trajectoryStats,
  useTrajectory,
} from './useTrajectory'
import { useElapsed } from './useElapsed'

/**
 * 对话页：专注实时推进对话与上下文快速回顾，与事后多维审计的轨迹页区分开。
 *
 * - 从轨迹页点击「继续会话」进入时，直接复用轨迹页已加载完的 turns 缓存，
 *   事件流带 `omitTranscript=1` 跳过几十 MB 的首帧全量回放，只收增量 `transcript_append`；
 * - 使用独立的 `ChatReadingView`：保留左侧 Outline 大纲树，将连续调用的 tool call 汇聚到
 *   默认折叠的区域中，支持按需展开单次 tool call 查看参数与结果。
 */

function RunningTime({ startedAt }: { startedAt: number }) {
  const seconds = useElapsed(startedAt)
  const label = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
  return <span className="pichat-tool-time">已运行 {label}</span>
}

export function ChatPage({ sessionId }: { sessionId: string | null }) {
  const { cwd: navCwd, toTrajectory } = usePiNav()
  const { home } = usePi()
  const { root, listing, api } = useSessionsController()
  const chat = useChatController()
  const { active } = chat

  const row = useMemo(
    () => (sessionId === null ? null : (listing?.sessions.find((item) => item.id === sessionId) ?? null)),
    [listing, sessionId],
  )
  const live = sessionId !== null && active?.sessionId === sessionId
  const lazyResume = sessionId !== null && !live && chat.pendingResume?.sessionId === sessionId

  // 优先复用轨迹页已经加载完的 turns 缓存，避免进对话页后再拉一次文件或全量事件流。
  const cached = getCachedTrajectory(sessionId)
  const hasCached = cached?.done === true

  const streamMode =
    sessionId !== null &&
    !hasCached &&
    !live &&
    row?.kind === 'chat' &&
    row.runtimes.some((fact) => fact.origin === 'local')
  const { text: streamText } = useTranscriptStream(streamMode && sessionId ? chat.api.chatStreamUrl(sessionId) : null)
  const streamParsed = useMemo(() => (streamText !== null ? parseTranscript(streamText) : null), [streamText])

  const fileEnabled = sessionId !== null && !hasCached && !live && !streamMode
  const { state: file, retry: reloadFile } = useTrajectory(api, root, sessionId ?? '', fileEnabled)
  const size = row?.size
  const sizeRef = useRef(size)
  useEffect(() => {
    if (!fileEnabled) return
    const grew = sizeRef.current !== undefined && sizeRef.current !== size
    sizeRef.current = size
    if (grew) reloadFile()
  }, [size, fileEnabled, reloadFile])

  // 全量 transcript 帧（新建对话、压缩重写、或未跳过首帧时）到达后以它为准。
  const fullParsed = useMemo(
    () => (live && chat.transcript ? parseTranscript(chat.transcript) : null),
    [live, chat.transcript],
  )

  // 已缓存轨迹 + 增量 transcript_append：只在 cached.turns 末尾追加新增行，零全量重解析。
  const cachedWithAppends = useMemo(() => {
    if (!hasCached || !cached) return null
    const turns =
      live && chat.appendedTranscript ? appendTurns(cached.turns, chat.appendedTranscript) : cached.turns
    return {
      ok: true as const,
      value: { turns, stats: trajectoryStats(turns) },
    }
  }, [hasCached, cached, live, chat.appendedTranscript])

  useEffect(() => {
    if (sessionId && cachedWithAppends?.ok && chat.appendedTranscript) {
      setCachedTrajectory({
        sessionId,
        root: root ?? cached?.root ?? '',
        turns: cachedWithAppends.value.turns,
        done: true,
      })
    }
  }, [sessionId, cachedWithAppends, chat.appendedTranscript, root, cached?.root])

  const fallbackParsed = useMemo<
    ({ ok: true; value: { turns: unknown[]; stats: { turns: number; messages: number; tools: number } } } | { ok: false; message: string }) | null
  >(() => {
    if (cachedWithAppends) return cachedWithAppends
    if (streamMode && streamParsed) return streamParsed
    if (file.status === 'loading' || file.status === 'done') {
      return { ok: true, value: { turns: file.turns, stats: trajectoryStats(file.turns) } }
    }
    if (file.status === 'error') return { ok: false, message: file.message }
    return null
  }, [cachedWithAppends, streamMode, streamParsed, file])

  const sessionRunning = live
    ? Boolean(chat.streaming || active?.state === 'running')
    : Boolean(row?.runtimes.some((item) => item.status === 'running'))

  const shown = live && fullParsed ? fullParsed : fallbackParsed
  const revision = useRevision((shown?.ok ? shown : null) as AnyParsed | null)
  const hasTurns = Boolean(shown?.ok && shown.value.turns.length > 0)
  const scrollKey = `${shown?.ok ? shown.value.turns.length : 0}:${chat.transcript.length}:${chat.appendedTranscript.length}:${chat.partial.length}:${chat.thinking.length}:${chat.runningTools.length}:${chat.pending}:${chat.compacting ? 1 : 0}:${chat.retry?.attempt ?? 0}`
  const { bodyRef } = useThreadScroll(revision, scrollKey, hasTurns)

  const composerRef = useRef<ComposerHandle | null>(null)
  async function stop() {
    const recalled = await chat.abort()
    if (!recalled) return
    composerRef.current?.putBack(recalled)
  }

  // 标题：列表行有首条消息可退；刚建的对话还没落盘，从流式 transcript 里取首条用户消息。
  const title = row
    ? sessionTitle(row)
    : (active?.name ?? firstUserText(fullParsed) ?? (sessionId ? (active?.sessionId.slice(0, 12) ?? '会话') : '新对话'))
  const cwd = row?.cwd ?? active?.cwd ?? (sessionId ? '' : (navCwd ?? ''))

  const isStreamingActive = Boolean(chat.streaming || chat.partial || chat.thinking || chat.toolCallText)
  const streamRateKey = chat.streamMessageKey ?? (sessionId ? `${sessionId}:stream` : null)
  const streamMetrics = isStreamingActive ? (
    <LiveStreamMetrics
      active={isStreamingActive}
      rateKey={streamRateKey}
      thinking={chat.thinking}
      partial={chat.partial}
      toolCallText={chat.toolCallText}
    />
  ) : null

  const hasLiveTail = Boolean(
    chat.thinking ||
      chat.partial ||
      chat.toolCallText ||
      chat.runningTools.length > 0 ||
      chat.compacting ||
      chat.retry ||
      chat.pending > 0,
  )

  const liveTail = hasLiveTail ? (
    <div className="pichat-live-stream">
      {chat.thinking ? (
        <div className="pichat-streaming is-thinking">
          <div className="pichat-streaming-head">
            <span className="pichat-streaming-tag">思考</span>
            {!chat.partial ? streamMetrics : null}
          </div>
          <pre className="pichat-streaming-body">{chat.thinking}</pre>
        </div>
      ) : null}

      {chat.partial ? (
        <div className="pichat-streaming">
          <div className="pichat-streaming-head">
            <span className="pichat-streaming-tag">正在输出</span>
            <span>{active?.model ?? '默认模型'}</span>
            {streamMetrics}
          </div>
          <pre className="pichat-streaming-body">{chat.partial}</pre>
        </div>
      ) : null}

      {!chat.partial && !chat.thinking && chat.toolCallText ? (
        <div className="pichat-streaming">
          <div className="pichat-streaming-head">
            <span className="pichat-streaming-tag">正在生成工具调用</span>
            <span>{active?.model ?? '默认模型'}</span>
            {streamMetrics}
          </div>
        </div>
      ) : null}

      {chat.runningTools.length > 0 ? (
        <ul className="pichat-tools">
          {chat.runningTools.map((tool) => (
            <li key={tool.id} className="pichat-tool">
              <span className="pichat-tool-name">{tool.name}</span>
              {tool.detail ? (
                <span className="pichat-tool-detail" title={tool.detail}>
                  {tool.detail}
                </span>
              ) : null}
              <RunningTime startedAt={tool.startedAt} />
            </li>
          ))}
        </ul>
      ) : null}

      {chat.compacting ? <div className="pichat-pending">正在压缩上下文…</div> : null}
      {chat.retry ? (
        <div className="pichat-pending">
          正在重试（{chat.retry.attempt}/{chat.retry.maxAttempts}）：{chat.retry.message}
        </div>
      ) : null}
      {chat.pending > 0 ? <div className="pichat-pending">排队中：{chat.pending} 条</div> : null}
    </div>
  ) : null

  return (
    <div className="pichat pichat-workspace">
      <ThreadHeader
        title={title}
        badge={row?.originated === 'web' ? <WebOriginBadge /> : null}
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
        facts={sessionId !== null ? <FactsPanel sessionId={sessionId} tick={chat.factsTick} /> : null}
        actions={
          <>
            {chat.streaming ? (
              <button type="button" className="pichat-button is-sm" onClick={() => void stop()}>
                停止
              </button>
            ) : null}
            {sessionId !== null ? (
              <button
                type="button"
                className="pichat-button is-sm"
                title="切换到轨迹页进行多维查看与检索"
                onClick={() => toTrajectory(sessionId)}
              >
                轨迹
              </button>
            ) : null}
          </>
        }
      />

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
      {lazyResume ? (
        <div className="pichat-banner">
          <span>这条会话正被别的进程开着；发出消息会在它的分叉上续接，原文件不动。</span>
        </div>
      ) : null}
      {chat.optionsError ? <div className="pichat-banner is-error">{chat.optionsError}</div> : null}
      {chat.notice ? (
        <div className="pichat-banner">
          <span>{chat.notice.message}</span>
          <button type="button" className="pichat-link" onClick={chat.clearNotice}>
            知道了
          </button>
        </div>
      ) : null}

      <div className="pichat-thread is-chat" ref={bodyRef}>
        {hasTurns && shown?.ok ? (
          <div className="trajectory-ledger pichat-reading-host">
            <ChatReadingView turns={shown.value.turns} title={cwd || title} isRunning={sessionRunning}>
              {liveTail}
            </ChatReadingView>
          </div>
        ) : shown && !shown.ok ? (
          <div className="pichat-center">
            <p className="pichat-error">解析会话内容失败：{shown.message}</p>
          </div>
        ) : sessionId === null ? (
          <EmptyHint row={null} stats={null}>
            <p>{cwd ? `工作目录 ${cwd}` : '在左侧点一个目录，或者点一条会话。'}</p>
            <p className="pichat-hint">模型与思考级别在输入框下方选择，发出第一条消息即建会话。</p>
          </EmptyHint>
        ) : (
          <EmptyHint row={row} stats={shown?.ok ? shown.value.stats : null}>
            <p>
              {live
                ? '发一条消息开始这段对话。'
                : lazyResume
                  ? '发一条消息开始这段对话；将在原会话的分叉上继续。'
                  : '正在装配运行时…'}
            </p>
          </EmptyHint>
        )}

        {!hasTurns ? liveTail : null}
      </div>

      {live && chat.uiRequests[0] ? <UiRequestPanel uiRequests={chat.uiRequests} answer={chat.answer} /> : null}

      {/* 不按会话建键：从空对话页到建完对话，输入框是同一个，用户正在打的字不丢。 */}
      <Composer ref={composerRef} sessionId={sessionId} />
    </div>
  )
}
