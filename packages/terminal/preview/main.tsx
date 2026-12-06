import { StrictMode, useCallback, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { TerminalSize } from '@ursi/terminal-channel'
import {
  TerminalView,
  type TerminalBridgeState,
  type TerminalViewHandle,
} from '../src/TerminalView'
import '../src/style.css'
import './preview.css'

const encoder = new TextEncoder()

interface MockSocketControl {
  emitClosed: (message?: string) => void
  emitError: (message?: string) => void
}

function createMockPtySocket(
  tabLabel: string,
  initialSize: TerminalSize,
  onLog: (entry: string) => void,
  onResize: (size: TerminalSize) => void,
): { socket: WebSocket; control: MockSocketControl } {
  let lineBuffer = ''
  let closed = false

  const socket = {
    readyState: WebSocket.CONNECTING,
    binaryType: 'arraybuffer' as BinaryType,
    bufferedAmount: 0,
    onopen: null as ((ev: Event) => void) | null,
    onmessage: null as ((ev: MessageEvent) => void) | null,
    onerror: null as ((ev: Event) => void) | null,
    onclose: null as ((ev: CloseEvent) => void) | null,
    send(raw: string) {
      if (closed) return
      let frame: { type: string; data?: string; cols?: number; rows?: number } | null = null
      try {
        frame = JSON.parse(raw)
      } catch {
        return
      }
      if (!frame) return
      if (frame.type === 'resize' && typeof frame.cols === 'number' && typeof frame.rows === 'number') {
        onResize({ cols: frame.cols, rows: frame.rows })
        onLog(`[${tabLabel}] resize -> ${frame.cols}x${frame.rows}`)
        return
      }
      if (frame.type === 'input' && typeof frame.data === 'string') {
        handleInput(frame.data)
      }
    },
    close() {
      if (closed) return
      closed = true
      ;(socket as { readyState: number }).readyState = WebSocket.CLOSED
    },
  } as unknown as WebSocket

  const writePty = (text: string) => {
    if (closed) return
    const bytes = encoder.encode(text)
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    socket.onmessage?.({ data: buffer } as MessageEvent)
  }

  const writeEvent = (payload: Record<string, unknown>) => {
    if (closed) return
    socket.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent)
  }

  const prompt = () => writePty(`\r\n\x1b[32m${tabLabel}>\x1b[0m `)

  const runCommand = (cmd: string) => {
    const trimmed = cmd.trim()
    if (!trimmed) {
      prompt()
      return
    }
    if (trimmed === 'help') {
      writePty(
        '\r\n可用命令: help | sync | osc7 | title | clear\r\n' +
          '链接测试: https://example.com/docs/terminal?tab=1#top\r\n' +
          '路径测试: /Users/dev/ursi-flow/packages/terminal/src/TerminalView.tsx:42:5  apps/fs-web/SPEC.md\r\n',
      )
      prompt()
      return
    }
    if (trimmed === 'sync') {
      writePty('\x1b[?2026h\r\n[DEC 2026] 同步帧开始...\r\n[DEC 2026] 整帧合并输出完成。\x1b[?2026l')
      onLog(`[${tabLabel}] 触发 DEC 2026 同步输出帧`)
      prompt()
      return
    }
    if (trimmed === 'osc7') {
      const target = `/Users/dev/ursi-flow/${tabLabel}`
      writePty(`\x1b]7;file://localhost${target}\x07\r\n已发送 OSC 7 目录通知: ${target}`)
      prompt()
      return
    }
    if (trimmed === 'title') {
      const title = `${tabLabel} · Mock Title ${new Date().toLocaleTimeString()}`
      writePty(`\x1b]2;${title}\x07\r\n已更新标题: ${title}`)
      prompt()
      return
    }
    if (trimmed === 'clear') {
      writePty('\x1b[2J\x1b[H')
      prompt()
      return
    }
    writePty(`\r\necho: ${trimmed}`)
    prompt()
  }

  const handleInput = (data: string) => {
    for (const ch of data) {
      if (ch === '\r') {
        const current = lineBuffer
        lineBuffer = ''
        runCommand(current)
      } else if (ch === '\x7f') {
        if (lineBuffer.length > 0) {
          lineBuffer = lineBuffer.slice(0, -1)
          writePty('\b \b')
        }
      } else if (ch === '\x03') {
        lineBuffer = ''
        writePty('^C')
        prompt()
      } else if (ch >= ' ' || ch === '\t') {
        lineBuffer += ch
        writePty(ch)
      }
    }
  }

  setTimeout(() => {
    if (closed) return
    ;(socket as { readyState: number }).readyState = WebSocket.OPEN
    socket.onopen?.(new Event('open'))
    writeEvent({ type: 'meta', sessionId: `mock-${tabLabel}`, cwd: '/Users/dev/ursi-flow' })
    writePty(
      `\x1b[1m@ursi/terminal Mock PTY (${tabLabel})\x1b[0m · 初始尺寸 ${initialSize.cols}x${initialSize.rows}\r\n` +
        '输入字符回显，或输入 help / sync / osc7 / title / clear。\r\n' +
        '试试 Cmd/Ctrl+点击: https://github.com/xtermjs/xterm.js 与 packages/terminal/src/bridge.ts:12:3\r\n',
    )
    prompt()
  }, 40)

  return {
    socket,
    control: {
      emitClosed(message = 'Mock 会话已主动关闭') {
        if (closed) return
        writeEvent({ type: 'closed', message })
        closed = true
        ;(socket as { readyState: number }).readyState = WebSocket.CLOSED
        socket.onclose?.({ reason: message } as CloseEvent)
      },
      emitError(message = 'Mock PTY 通道异常\n第二行归一化测试') {
        if (closed) return
        writeEvent({ type: 'error', message })
        closed = true
        ;(socket as { readyState: number }).readyState = WebSocket.CLOSED
        socket.onclose?.({ reason: message } as CloseEvent)
      },
    },
  }
}

interface TabSession {
  id: 'tab-a' | 'tab-b'
  label: string
  revision: number
}

function App() {
  const [tabs, setTabs] = useState<TabSession[]>([
    { id: 'tab-a', label: 'Tab A', revision: 1 },
    { id: 'tab-b', label: 'Tab B', revision: 1 },
  ])
  const [activeId, setActiveId] = useState<'tab-a' | 'tab-b'>('tab-a')
  const [light, setLight] = useState(false)
  const [fontSize, setFontSize] = useState(13)
  const [showRenderer, setShowRenderer] = useState(true)
  const [cwd, setCwd] = useState('/Users/dev/ursi-flow')
  const [title, setTitle] = useState('Mock Shell')
  const [stateMap, setStateMap] = useState<Record<string, TerminalBridgeState>>({})
  const [sizeMap, setSizeMap] = useState<Record<string, TerminalSize>>({})
  const [logs, setLogs] = useState<string[]>([])

  const handlesRef = useRef<Record<string, TerminalViewHandle | null>>({})
  const controlsRef = useRef<Record<string, MockSocketControl>>({})

  const appendLog = useCallback((entry: string) => {
    const stamp = new Date().toLocaleTimeString()
    setLogs((prev) => [`${stamp} ${entry}`, ...prev].slice(0, 60))
  }, [])

  const reconnectActive = () => {
    setTabs((prev) =>
      prev.map((tab) => (tab.id === activeId ? { ...tab, revision: tab.revision + 1 } : tab)),
    )
    appendLog(`[${activeId}] 手动重建会话`)
  }

  return (
    <div className="pv-shell">
      <div className="pv-toolbar">
        <div className="pv-group">
          <h1 className="pv-title">@ursi/terminal</h1>
          {tabs.map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={activeId === tab.id ? 'pv-btn is-active' : 'pv-btn'}
              onClick={() => setActiveId(tab.id)}
            >
              {tab.label} ({stateMap[tab.id] ?? 'connecting'})
            </button>
          ))}
        </div>

        <div className="pv-group">
          <button type="button" className="pv-btn" onClick={() => setLight((v) => !v)}>
            主题: {light ? '亮色' : '暗色'}
          </button>
          <button
            type="button"
            className="pv-btn"
            onClick={() => setFontSize((v) => (v === 13 ? 15 : v === 15 ? 12 : 13))}
          >
            字号: {fontSize}px
          </button>
          <button type="button" className="pv-btn" onClick={() => setShowRenderer((v) => !v)}>
            渲染角标: {showRenderer ? '开' : '关'}
          </button>
          <button
            type="button"
            className="pv-btn"
            onClick={() => handlesRef.current[activeId]?.openSearch()}
          >
            搜索 (Cmd/Ctrl+F)
          </button>
          <button
            type="button"
            className="pv-btn"
            onClick={() => controlsRef.current[activeId]?.emitClosed()}
          >
            模拟关闭
          </button>
          <button
            type="button"
            className="pv-btn is-danger"
            onClick={() => controlsRef.current[activeId]?.emitError()}
          >
            模拟异常
          </button>
          <button type="button" className="pv-btn" onClick={reconnectActive}>
            重连当前标签
          </button>
        </div>
      </div>

      <div className="pv-main">
        <div className="pv-stage">
          {tabs.map((tab) => (
            <TerminalView
              key={`${tab.id}:${tab.revision}`}
              className="pv-pane"
              active={activeId === tab.id}
              light={light}
              fontSize={fontSize}
              showRenderer={showRenderer}
              header={
                <div className="pv-header">
                  <span>{tab.label} · visibility 保活中</span>
                  <span>
                    {sizeMap[tab.id] ? `${sizeMap[tab.id].cols}x${sizeMap[tab.id].rows}` : '--'}
                  </span>
                </div>
              }
              connect={(size) => {
                setSizeMap((prev) => ({ ...prev, [tab.id]: size }))
                const { socket, control } = createMockPtySocket(
                  tab.id,
                  size,
                  appendLog,
                  (nextSize) => setSizeMap((prev) => ({ ...prev, [tab.id]: nextSize })),
                )
                controlsRef.current[tab.id] = control
                return socket
              }}
              onReady={(handle) => {
                handlesRef.current[tab.id] = handle
              }}
              onState={(state, msg) => {
                setStateMap((prev) => ({ ...prev, [tab.id]: state }))
                appendLog(`[${tab.id}] state -> ${state}${msg ? ` (${msg})` : ''}`)
              }}
              onCwd={(nextCwd) => {
                setCwd(nextCwd)
                appendLog(`[${tab.id}] OSC 7 cwd -> ${nextCwd}`)
              }}
              onTitleChange={(nextTitle) => {
                setTitle(nextTitle)
                appendLog(`[${tab.id}] title -> ${nextTitle}`)
              }}
              onOpenPath={(link) => {
                appendLog(
                  `[${tab.id}] openPath -> ${link.path}${link.line ? `:${link.line}` : ''}${link.column ? `:${link.column}` : ''}`,
                )
              }}
              onRendererChange={(kind) => appendLog(`[${tab.id}] renderer -> ${kind}`)}
              onSettled={(size) => setSizeMap((prev) => ({ ...prev, [tab.id]: size }))}
            />
          ))}
        </div>

        <aside className="pv-sidebar">
          <h2>状态与事件日志</h2>
          <dl className="pv-stats">
            <dt>当前标签</dt>
            <dd>{activeId}</dd>
            <dt>OSC 7 目录</dt>
            <dd title={cwd}>{cwd}</dd>
            <dt>终端标题</dt>
            <dd title={title}>{title}</dd>
          </dl>
          <ul className="pv-log">
            {logs.map((item, idx) => (
              <li key={idx}>{item}</li>
            ))}
          </ul>
        </aside>
      </div>
    </div>
  )
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
