import './style.css'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
  type Ref,
} from 'react'
import type { ISearchOptions, SearchAddon } from '@xterm/addon-search'
import { copyText } from '@ursi/clipboard'
import type { TerminalSize } from '@ursi/terminal-channel'
import {
  createTerminalWriteBatcher,
  createWriteBatcher,
  type TerminalWriteBatcher,
  type TerminalWriteBatcherOptions,
  type WriteBatcher,
  type WriteBatcherOptions,
} from './batcher'
import {
  canUseWebgl,
  decodeOsc52Payload,
  isCopyShortcut,
  openTerminalBridge,
  parseOsc7Cwd,
  TERMINAL_FONT_FALLBACK,
  TERMINAL_SCROLLBACK_ROWS,
  type TerminalBridge,
  type TerminalBridgeEvent,
  type TerminalBridgeOptions,
  type TerminalBridgeState,
} from './bridge'
import {
  createTerminalLinkProvider,
  extractTerminalHttpLinks,
  extractTerminalPathLinks,
  isMacPlatform,
  openExternalUrl,
  terminalLinkHint,
  type ParsedHttpLink,
  type ParsedPathLink,
  type TerminalLinkProviderOptions,
} from './links'
import {
  DARK_SEARCH_DECORATIONS,
  DARK_THEME,
  LIGHT_SEARCH_DECORATIONS,
  LIGHT_THEME,
  sameTerminalTheme,
  terminalBackground,
  terminalMinimumContrastRatio,
  terminalSearchDecorations,
  terminalTheme,
} from './theme'

export {
  canUseWebgl,
  createTerminalLinkProvider,
  createTerminalWriteBatcher,
  createWriteBatcher,
  DARK_SEARCH_DECORATIONS,
  DARK_THEME,
  decodeOsc52Payload,
  extractTerminalHttpLinks,
  extractTerminalPathLinks,
  isCopyShortcut,
  isMacPlatform,
  LIGHT_SEARCH_DECORATIONS,
  LIGHT_THEME,
  openExternalUrl,
  openTerminalBridge,
  parseOsc7Cwd,
  sameTerminalTheme,
  TERMINAL_FONT_FALLBACK,
  TERMINAL_SCROLLBACK_ROWS,
  terminalBackground,
  terminalLinkHint,
  terminalMinimumContrastRatio,
  terminalSearchDecorations,
  terminalTheme,
  type ParsedHttpLink,
  type ParsedPathLink,
  type SearchAddon,
  type TerminalBridge,
  type TerminalBridgeEvent,
  type TerminalBridgeOptions,
  type TerminalBridgeState,
  type TerminalLinkProviderOptions,
  type TerminalSize,
  type TerminalWriteBatcher,
  type TerminalWriteBatcherOptions,
  type WriteBatcher,
  type WriteBatcherOptions,
}

export interface TerminalViewHandle {
  focus: () => void
  sendInput: (data: string) => void
  syncSizeNow: () => void
  getSelection: () => string
  hasSelection: () => boolean
  copySelection: () => void
  getRenderer: () => 'webgl' | 'dom'
  refresh: () => void
  openSearch: () => void
}

export interface TerminalViewProps {
  connect: (size: TerminalSize) => WebSocket
  active?: boolean
  light?: boolean
  fontSize?: number
  resizeEnabled?: boolean
  readOnlyInput?: boolean
  autoCopySelection?: boolean
  preferWebgl?: boolean
  showRenderer?: boolean
  header?: ReactNode
  children?: ReactNode
  className?: string
  style?: CSSProperties
  ref?: Ref<TerminalViewHandle>
  onReady?: (handle: TerminalViewHandle | null) => void
  onState?: (state: TerminalBridgeState, message?: string) => void
  onEvent?: (event: TerminalBridgeEvent) => void
  onCwd?: (cwd: string) => void
  onTitleChange?: (title: string) => void
  onOpenPath?: (link: ParsedPathLink) => void
  onCopyResult?: (error: string) => void
  onRendererChange?: (renderer: 'webgl' | 'dom') => void
  onSettled?: (size: TerminalSize) => void
  onContextMenu?: (event: MouseEvent<HTMLDivElement>) => void
}

interface SearchResults {
  resultIndex: number
  resultCount: number
}

const EMPTY_RESULTS: SearchResults = { resultIndex: -1, resultCount: 0 }
const COPY_TOAST_MS = 1600

function safeFind(
  search: (term: string, options?: ISearchOptions) => boolean,
  term: string,
  options: ISearchOptions,
  onInvalid?: () => void,
): boolean {
  if (options.regex) {
    try {
      new RegExp(term)
    } catch {
      onInvalid?.()
      return false
    }
  }
  try {
    return search(term, options)
  } catch (error) {
    if (error instanceof SyntaxError) {
      onInvalid?.()
      return false
    }
    if (error instanceof Error && /only accepts positive integers/i.test(error.message)) {
      return false
    }
    throw error
  }
}

function defaultBannerText(state: TerminalBridgeState): string | null {
  switch (state) {
    case 'connecting':
      return '正在连接终端…'
    case 'ended':
      return '会话已结束'
    case 'error':
      return '终端连接异常'
    case 'live':
      return null
  }
}

export function TerminalView({
  connect,
  active = true,
  light = false,
  fontSize = 13,
  resizeEnabled = true,
  readOnlyInput = false,
  autoCopySelection,
  preferWebgl,
  showRenderer = false,
  header,
  children,
  className,
  style,
  ref,
  onReady,
  onState,
  onEvent,
  onCwd,
  onTitleChange,
  onOpenPath,
  onCopyResult,
  onRendererChange,
  onSettled,
  onContextMenu,
}: TerminalViewProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const bridgeRef = useRef<TerminalBridge | null>(null)
  const searchInputRef = useRef<HTMLInputElement>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const connectRef = useRef(connect)
  connectRef.current = connect
  const lightRef = useRef(light)
  lightRef.current = light
  const fontSizeRef = useRef(fontSize)
  fontSizeRef.current = fontSize
  const activeRef = useRef(active)
  activeRef.current = active
  const readOnlyInputRef = useRef(readOnlyInput)
  readOnlyInputRef.current = readOnlyInput
  const resizeEnabledRef = useRef(resizeEnabled)
  resizeEnabledRef.current = resizeEnabled
  const autoCopySelectionRef = useRef(autoCopySelection)
  autoCopySelectionRef.current = autoCopySelection
  const preferWebglRef = useRef(preferWebgl)
  preferWebglRef.current = preferWebgl
  const onReadyRef = useRef(onReady)
  onReadyRef.current = onReady
  const onStateRef = useRef(onState)
  onStateRef.current = onState
  const onEventRef = useRef(onEvent)
  onEventRef.current = onEvent
  const onCwdRef = useRef(onCwd)
  onCwdRef.current = onCwd
  const onTitleChangeRef = useRef(onTitleChange)
  onTitleChangeRef.current = onTitleChange
  const onOpenPathRef = useRef(onOpenPath)
  onOpenPathRef.current = onOpenPath
  const onCopyResultRef = useRef(onCopyResult)
  onCopyResultRef.current = onCopyResult
  const onRendererChangeRef = useRef(onRendererChange)
  onRendererChangeRef.current = onRendererChange
  const onSettledRef = useRef(onSettled)
  onSettledRef.current = onSettled

  const [bridgeState, setBridgeState] = useState<TerminalBridgeState>('connecting')
  const [bannerMessage, setBannerMessage] = useState<string | null>(null)
  const [copyToast, setCopyToast] = useState<{ ok: boolean; text: string } | null>(null)
  const [rendererKind, setRendererKind] = useState<'webgl' | 'dom'>('dom')
  const [linkHint, setLinkHint] = useState<string | null>(null)
  const [searchAddon, setSearchAddon] = useState<SearchAddon | null>(null)
  const [searchOpen, setSearchOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [caseSensitive, setCaseSensitive] = useState(false)
  const [regex, setRegex] = useState(false)
  const [searchResults, setSearchResults] = useState<SearchResults>(EMPTY_RESULTS)

  const showCopyToast = useCallback((error: string) => {
    setCopyToast(
      error
        ? { ok: false, text: error }
        : { ok: true, text: '已复制选中内容' },
    )
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current)
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null
      setCopyToast(null)
    }, COPY_TOAST_MS)
  }, [])

  const handleCopyResult = useCallback(
    (error: string) => {
      showCopyToast(error)
      onCopyResultRef.current?.(error)
    },
    [showCopyToast],
  )

  const copySelection = useCallback(() => {
    const text = bridgeRef.current?.getSelection() ?? ''
    if (!text) return
    void copyText(text)
      .then(() => handleCopyResult(''))
      .catch((error: unknown) => {
        handleCopyResult((error instanceof Error ? error.message : String(error)) || '复制失败')
      })
  }, [handleCopyResult])

  const openSearch = useCallback(() => {
    setSearchOpen(true)
    const input = searchInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [])

  const handle = useMemo<TerminalViewHandle>(
    () => ({
      focus: () => bridgeRef.current?.focus(),
      sendInput: (data: string) => bridgeRef.current?.sendInput(data),
      syncSizeNow: () => bridgeRef.current?.syncSizeNow(),
      getSelection: () => bridgeRef.current?.getSelection() ?? '',
      hasSelection: () => bridgeRef.current?.hasSelection() ?? false,
      copySelection,
      getRenderer: () => bridgeRef.current?.getRenderer() ?? 'dom',
      refresh: () => bridgeRef.current?.refresh(),
      openSearch,
    }),
    [copySelection, openSearch],
  )

  useImperativeHandle(ref, () => handle, [handle])

  // 建桥生命周期仅在挂载/卸载时运行，绝不因回调或属性变化重建 WebSocket。
  useEffect(() => {
    const host = hostRef.current
    if (!host) return

    setBridgeState('connecting')
    setBannerMessage(null)
    setCopyToast(null)
    setLinkHint(null)
    setSearchOpen(false)

    const bridge = openTerminalBridge({
      host,
      light: lightRef.current,
      fontSize: fontSizeRef.current,
      resizeEnabled: resizeEnabledRef.current,
      active: activeRef.current,
      readOnlyInput: readOnlyInputRef.current,
      autoCopySelection: autoCopySelectionRef.current,
      preferWebgl: preferWebglRef.current,
      connect: (size) => connectRef.current(size),
      onState: (next, message) => {
        setBridgeState(next)
        setBannerMessage(message ?? null)
        onStateRef.current?.(next, message)
      },
      onEvent: (event) => onEventRef.current?.(event),
      onCwd: (cwd) => onCwdRef.current?.(cwd),
      onTitleChange: (title) => onTitleChangeRef.current?.(title),
      onOpenPath: onOpenPathRef.current ? (link) => onOpenPathRef.current?.(link) : undefined,
      onCopyResult: handleCopyResult,
      onRendererChange: (kind) => {
        setRendererKind(kind)
        onRendererChangeRef.current?.(kind)
      },
      onSettled: (size) => onSettledRef.current?.(size),
      onHoverLink: (hint) => setLinkHint(hint),
    })

    bridgeRef.current = bridge
    setSearchAddon(bridge.searchAddon)
    setRendererKind(bridge.getRenderer())
    onReadyRef.current?.(handle)

    return () => {
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = null
      }
      onReadyRef.current?.(null)
      bridgeRef.current = null
      setSearchAddon(null)
      bridge.dispose()
    }
  }, [handle, handleCopyResult])

  useEffect(() => {
    bridgeRef.current?.setTheme(light)
  }, [light])

  useEffect(() => {
    bridgeRef.current?.setFontSize(fontSize)
  }, [fontSize])

  useEffect(() => {
    bridgeRef.current?.setResizeEnabled(resizeEnabled)
  }, [resizeEnabled])

  useEffect(() => {
    const bridge = bridgeRef.current
    if (!bridge) return
    if (!active) {
      bridge.setActive(false)
      return
    }
    const frame = requestAnimationFrame(() => {
      bridge.setActive(true)
      bridge.refresh()
      bridge.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [active])

  const closeSearch = useCallback(() => {
    setSearchOpen(false)
    bridgeRef.current?.focus()
  }, [])

  const findInTerminal = useCallback(
    (direction: 'next' | 'previous', incremental = false) => {
      if (!searchAddon || !searchQuery) return
      const options: ISearchOptions = {
        caseSensitive,
        regex,
        incremental,
        decorations: terminalSearchDecorations(light),
      }
      const clearInvalidSearch = () => {
        try {
          searchAddon.clearDecorations()
        } catch {
          // ignore
        }
        try {
          searchAddon.findNext('')
        } catch {
          // ignore
        }
        setSearchResults(EMPTY_RESULTS)
      }
      if (direction === 'next') {
        safeFind(
          (term, opts) => searchAddon.findNext(term, opts),
          searchQuery,
          options,
          clearInvalidSearch,
        )
      } else {
        safeFind(
          (term, opts) => searchAddon.findPrevious(term, opts),
          searchQuery,
          options,
          clearInvalidSearch,
        )
      }
    },
    [caseSensitive, light, regex, searchAddon, searchQuery],
  )

  useEffect(() => {
    if (!searchOpen) return
    const input = searchInputRef.current
    input?.focus()
    input?.select()
  }, [searchOpen])

  useEffect(() => {
    if (!searchAddon) return
    const disposable = searchAddon.onDidChangeResults(setSearchResults)
    return () => disposable.dispose()
  }, [searchAddon])

  useEffect(() => {
    if (!searchAddon) return
    if (!searchOpen || !searchQuery) {
      searchAddon.clearDecorations()
      searchAddon.findNext('')
      setSearchResults(EMPTY_RESULTS)
      return
    }
    findInTerminal('next', true)
  }, [findInTerminal, searchAddon, searchOpen, searchQuery])

  const handleKeyDownCapture = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!active) return
    const primary = event.ctrlKey !== event.metaKey
    if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      event.preventDefault()
      event.stopPropagation()
      openSearch()
    }
  }

  const searchStatus = !searchQuery
    ? '0/0'
    : searchResults.resultCount === 0
      ? '无结果'
      : searchResults.resultIndex === -1
        ? `${searchResults.resultCount}+`
        : `${searchResults.resultIndex + 1}/${searchResults.resultCount}`

  const statusText = copyToast ? copyToast.text : (bannerMessage ?? defaultBannerText(bridgeState))
  const showBanner = Boolean(copyToast || (bridgeState !== 'live' && statusText))
  const bannerClass = copyToast
    ? copyToast.ok
      ? 'ursi-terminal-banner is-ok'
      : 'ursi-terminal-banner is-error'
    : bridgeState === 'error'
      ? 'ursi-terminal-banner is-error'
      : 'ursi-terminal-banner'

  return (
    <div
      className={className ? `ursi-terminal ${className}` : 'ursi-terminal'}
      data-theme={light ? 'light' : 'dark'}
      style={{
        background: terminalBackground(light),
        ...style,
        visibility: active ? 'inherit' : 'hidden',
      }}
      onKeyDownCapture={handleKeyDownCapture}
      onContextMenu={onContextMenu}
    >
      {header}
      <div className="ursi-terminal-stage">
        <div className="ursi-terminal-host" ref={hostRef} />
        {searchOpen ? (
          <div
            className="ursi-terminal-search"
            data-terminal-search-root
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Escape') {
                event.preventDefault()
                closeSearch()
              } else if (event.key === 'Enter') {
                event.preventDefault()
                findInTerminal(event.shiftKey ? 'previous' : 'next')
              }
            }}
          >
            <input
              ref={searchInputRef}
              value={searchQuery}
              placeholder="搜索终端内容"
              onChange={(event) => setSearchQuery(event.target.value)}
            />
            <button
              type="button"
              aria-pressed={caseSensitive}
              aria-label="区分大小写"
              title="区分大小写"
              className={caseSensitive ? 'active' : undefined}
              onClick={() => setCaseSensitive((value) => !value)}
            >
              Aa
            </button>
            <button
              type="button"
              aria-pressed={regex}
              aria-label="正则表达式"
              title="正则表达式"
              className={regex ? 'active' : undefined}
              onClick={() => setRegex((value) => !value)}
            >
              .*
            </button>
            <span className="ursi-terminal-search-status">{searchStatus}</span>
            <button
              type="button"
              title="上一个（Shift+Enter）"
              onClick={() => findInTerminal('previous')}
            >
              ↑
            </button>
            <button
              type="button"
              title="下一个（Enter）"
              onClick={() => findInTerminal('next')}
            >
              ↓
            </button>
            <button type="button" title="关闭（Esc）" onClick={closeSearch}>
              ×
            </button>
          </div>
        ) : null}
        {showRenderer ? (
          <div className="ursi-terminal-renderer" aria-label="终端渲染器">
            {rendererKind === 'webgl' ? 'WebGL' : 'DOM'}
          </div>
        ) : null}
        {linkHint ? <div className="ursi-terminal-link-tooltip">{linkHint}</div> : null}
        {showBanner && statusText ? <div className={bannerClass}>{statusText}</div> : null}
      </div>
      {children}
    </div>
  )
}
