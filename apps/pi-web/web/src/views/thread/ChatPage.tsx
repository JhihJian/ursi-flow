import { useEffect, useMemo, useRef, useState } from 'react'
import { parse } from '@ursi/location'
import { Dialog } from '@ursi/sidebar'
import { DirCompleter, type DeviceOption } from '@ursi/directory-picker'
import { usePi } from '../../pi-context'
import { usePiNav } from '../../pi-nav'
import { usePiHost } from '../../host'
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
import { useElapsed } from './useElapsed'

/**
 * 对话页：专注实时推进对话与上下文回顾。
 *
 * - 顶栏保留「本次运行」事实胶囊（FactsPanel）；
 * - 主区使用 `ChatReadingView`（左侧 Outline 大纲树 + 折叠汇聚的 tool call），
 *   流式思考、输出、工具、重试与压缩进展内联在末尾；
 * - 空对话页支持选目录（工作台接入 fs-web 时弹框浏览，独立入口行内输入）。
 */

function RunningTime({ startedAt }: { startedAt: number }) {
  const seconds = useElapsed(startedAt)
  const label = seconds >= 60 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${seconds}s`
  return <span className="pichat-tool-time">已运行 {label}</span>
}

function CwdDialog({
  initial,
  onPick,
  onClose,
}: {
  initial: string
  onPick: (path: string) => void
  onClose: () => void
}) {
  const host = usePiHost()
  const [devices, setDevices] = useState<DeviceOption[]>([])
  const [commands, setCommands] = useState<Record<string, string>>({})
  const [error, setError] = useState<string | null>(null)
  const listDevices = host.devices
  const deviceCommandOf = host.deviceCommandOf
  useEffect(() => {
    if (!listDevices) return
    let cancelled = false
    listDevices()
      .then(async (list) => {
        if (cancelled) return
        setDevices(list)
        if (!deviceCommandOf) return
        const entries = await Promise.all(
          list.map(async (item) => [item.device, await deviceCommandOf(item.device)] as const),
        )
        if (!cancelled) {
          setCommands(
            Object.fromEntries(entries.filter((pair): pair is readonly [string, string] => typeof pair[1] === 'string')),
          )
        }
      })
      .catch(() => {
        if (!cancelled) setDevices([])
      })
    return () => {
      cancelled = true
    }
  }, [listDevices, deviceCommandOf])

  if (!host.listDir) return null
  return (
    <Dialog open title="选择工作目录" onClose={onClose} width={620}>
      {error ? <p className="pichat-banner is-error">{error}</p> : null}
      <DirCompleter
        variant="dialog"
        listDir={host.listDir}
        createDir={host.createDir}
        devices={devices}
        deviceCommandOf={(device) => commands[device]}
        initial={initial}
        submitLabel="用这个目录"
        onCancel={onClose}
        onPick={(uri) => {
          if (uri.startsWith('ssh://')) {
            setError('pi 只能在本机目录运行')
            return
          }
          setError(null)
          onPick(uri.startsWith('file://') ? parse(uri).path : uri)
          onClose()
        }}
      />
    </Dialog>
  )
}

export function ChatPage({ sessionId }: { sessionId: string | null }) {
  const { cwd: navCwd, setCwd } = usePiNav()
  const { home } = usePi()
  const host = usePiHost()
  const { root, listing, api } = useSessionsController()
  const chat = useChatController()
  const { active } = chat

  const [pickingDir, setPickingDir] = useState(false)
  const [manualDir, setManualDir] = useState<string | null>(null)

  const row = useMemo(
    () => (sessionId === null ? null : (listing?.sessions.find((item) => item.id === sessionId) ?? null)),
    [listing, sessionId],
  )
  const live = sessionId !== null && active?.sessionId === sessionId
  const lazyResume = sessionId !== null && !live && chat.pendingResume?.sessionId === sessionId
  // 外部终端刚启动但还没发过消息时没有落盘文件，跳过只读轨迹与运行事实请求，待写出首条消息后再拉。
  const unpersistedExternal = Boolean(row && !row.path && !live)

  // 惰性分叉或装配期间的只读前文预览：拉一次文本，live 事件流接上后立即切到 chat.transcript。
  const [preview, setPreview] = useState<{ forId: string; text: string } | null>(null)
  const needPreview = sessionId !== null && (!live || !chat.transcript) && !unpersistedExternal
  useEffect(() => {
    if (!needPreview || !sessionId) return
    let cancelled = false
    void api
      .fetchSessionText(root ?? '', sessionId)
      .then((text) => {
        if (!cancelled) setPreview({ forId: sessionId, text })
      })
      .catch(() => {
        if (!cancelled) setPreview(null)
      })
    return () => {
      cancelled = true
    }
  }, [needPreview, sessionId, root, api])

  const previewText = preview && preview.forId === sessionId ? preview.text : null
  const previewParsed = useMemo(
    () => (previewText !== null ? parseTranscript(previewText) : null),
    [previewText],
  )

  const fullParsed = useMemo(
    () => (live && chat.transcript ? parseTranscript(chat.transcript) : null),
    [live, chat.transcript],
  )

  const sessionRunning = live
    ? Boolean(chat.streaming || active?.state === 'running')
    : Boolean(row?.runtimes.some((item) => item.status === 'running'))

  const shown = live && fullParsed ? fullParsed : previewParsed
  const revision = useRevision((shown?.ok ? shown : null) as AnyParsed | null)
  const hasTurns = Boolean(shown?.ok && shown.value.turns.length > 0)
  const scrollKey = `${shown?.ok ? shown.value.turns.length : 0}:${chat.transcript.length}:${chat.partial.length}:${chat.thinking.length}:${chat.runningTools.length}:${chat.pending}:${chat.compacting ? 1 : 0}:${chat.retry?.attempt ?? 0}`
  const { bodyRef } = useThreadScroll(revision, scrollKey, hasTurns)

  const composerRef = useRef<ComposerHandle | null>(null)
  async function stop() {
    const recalled = await chat.abort()
    if (!recalled) return
    composerRef.current?.putBack(recalled)
  }

  const title = row
    ? sessionTitle(row)
    : (active?.name ?? firstUserText(fullParsed) ?? (sessionId ? (active?.sessionId.slice(0, 12) ?? '会话') : '新对话'))
  const defaultCwd = chat.options?.defaultCwd ?? ''
  const cwd = row?.cwd ?? active?.cwd ?? (sessionId ? '' : (navCwd ?? defaultCwd))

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
              ? `${home.name} · 选择工作目录`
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
        facts={sessionId !== null && !unpersistedExternal ? <FactsPanel sessionId={sessionId} tick={chat.factsTick} /> : null}
        actions={
          <>
            {sessionId === null ? (
              host.listDir ? (
                <button
                  type="button"
                  className="pichat-button is-sm"
                  onClick={() => setPickingDir(true)}
                >
                  选择目录
                </button>
              ) : (
                <button
                  type="button"
                  className="pichat-button is-sm"
                  onClick={() => setManualDir((cur) => (cur === null ? cwd : null))}
                >
                  {manualDir === null ? '目录' : '取消'}
                </button>
              )
            ) : null}
            {chat.streaming ? (
              <button type="button" className="pichat-button is-sm" onClick={() => void stop()}>
                停止
              </button>
            ) : null}
          </>
        }
      />

      {sessionId === null && manualDir !== null && !host.listDir ? (
        <form
          className="pichat-banner"
          onSubmit={(event) => {
            event.preventDefault()
            const trimmed = manualDir.trim()
            if (trimmed) setCwd(trimmed)
            setManualDir(null)
          }}
        >
          <input
            className="pichat-input"
            value={manualDir}
            placeholder="输入本机工作目录绝对路径"
            autoFocus
            onChange={(event) => setManualDir(event.target.value)}
          />
          <button type="submit" className="pichat-button is-sm is-primary">
            确定
          </button>
        </form>
      ) : null}

      {pickingDir ? (
        <CwdDialog
          initial={cwd}
          onPick={(path) => setCwd(path)}
          onClose={() => setPickingDir(false)}
        />
      ) : null}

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
          <span>
            {unpersistedExternal
              ? '这条会话正被别的进程开着，且还没有消息落盘；原终端发出首条消息前暂无法分叉，可在左侧新建对话。'
              : '这条会话正被别的进程开着；发出消息会在它的分叉上续接，原文件不动。'}
          </span>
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
            <p>{cwd ? `工作目录 ${cwd}` : '在顶栏选择工作目录，或者点击左侧活跃会话。'}</p>
            <p className="pichat-hint">模型与思考级别在输入框下方选择，发出第一条消息即建会话。</p>
          </EmptyHint>
        ) : (
          <EmptyHint row={row} stats={shown?.ok ? shown.value.stats : null}>
            <p>
              {live
                ? '发一条消息开始这段对话。'
                : lazyResume
                  ? unpersistedExternal
                    ? '原会话还没有消息落盘；请等待原终端发出首条消息后再续接，或在左侧新建对话。'
                    : '发一条消息开始这段对话；将在原会话的分叉上继续。'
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
