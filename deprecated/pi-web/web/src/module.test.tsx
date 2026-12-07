// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act, useEffect, useRef } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import { createPiModule } from './module'
import { resolvePiCwdFromUri } from './host'
import { useAppStore } from './pi-store'

vi.mock('@ursi/terminal', () => ({
  TerminalView: ({
    className,
    active = true,
    light = false,
    onReady,
    onState,
  }: {
    className?: string
    active?: boolean
    light?: boolean
    onReady?: (handle: {
      focus: () => void
      sendInput: (data: string) => void
      getSelection: () => string
      hasSelection: () => boolean
      copySelection: () => void
      getRenderer: () => 'webgl' | 'dom'
      refresh: () => void
      openSearch: () => void
    } | null) => void
    onState?: (state: 'connecting' | 'live' | 'ended' | 'error', message?: string) => void
  }) => {
    const onReadyRef = useRef(onReady)
    onReadyRef.current = onReady
    const onStateRef = useRef(onState)
    onStateRef.current = onState

    useEffect(() => {
      const handle = {
        focus: () => {},
        sendInput: () => {},
        getSelection: () => '',
        hasSelection: () => false,
        copySelection: () => {},
        getRenderer: () => 'dom' as const,
        refresh: () => {},
        openSearch: () => {},
      }
      onReadyRef.current?.(handle)
      onStateRef.current?.('live')
      return () => {
        onReadyRef.current?.(null)
      }
    }, [])

    return (
      <div
        className={className ? `ursi-terminal ${className}` : 'ursi-terminal'}
        data-theme={light ? 'light' : 'dark'}
        style={{ visibility: active ? 'visible' : 'hidden' }}
      />
    )
  },
}))

const NOW = Date.now() - 60_000

interface SessionEntityFixture {
  id: string
  state: string
  kind: string
  filePath: string | null
  cwd: string
  title: string | null
  persistence: string
  parentFile: string | null
  originated: 'web' | null
  seenAt: number
  origin: { kind: string; homeId: string; homePath: string }
  disk: null
  runtimes: Array<{ origin: 'local' | 'process'; status: 'idle' | 'running'; host: string; pid: number; updatedAt: number }>
  model: { provider: string; modelId: string; thinkingLevel: string } | null
  error: string | null
  capabilities: { canLoad: boolean; canTurn: boolean; canEvict: boolean; canDelete: boolean; canContinue: boolean; occupied: boolean }
}

const HOME = {
  id: 'home-1',
  name: '默认',
  path: '/tmp/pi-home',
  listed: true,
  sources: ['default' as const],
  valid: true,
  sessionsRoot: '/tmp/pi-home/sessions',
  skills: 1,
  agents: 1,
  mcpServers: 0,
  packages: 0,
  hasModels: true,
  hasAuth: true,
}

const EXTERNAL_SESSION: SessionEntityFixture = {
  id: 'sess-ext-1',
  state: 'discovered',
  kind: 'chat',
  filePath: '/tmp/pi-home/sessions/sess-ext-1.jsonl',
  cwd: '/tmp/proj',
  title: '外部终端会话任务',
  persistence: 'file',
  parentFile: null,
  originated: null,
  seenAt: NOW,
  origin: { kind: 'home', homeId: HOME.id, homePath: HOME.path },
  disk: null,
  runtimes: [{ origin: 'process', status: 'running', host: 'other', pid: 999, updatedAt: NOW }],
  model: { provider: 'anthropic', modelId: 'claude-sonnet-4', thinkingLevel: 'medium' },
  error: null,
  capabilities: { canLoad: true, canTurn: false, canEvict: false, canDelete: true, canContinue: true, occupied: true },
}

const WEB_SESSION: SessionEntityFixture = {
  ...EXTERNAL_SESSION,
  id: 'sess-web-1',
  title: 'Web TUI 会话',
  originated: 'web',
  runtimes: [{ origin: 'local', status: 'idle', host: 'localhost', pid: 1001, updatedAt: NOW }],
}

class EventSourceStub {
  static all: EventSourceStub[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    EventSourceStub.all.push(this)
    setTimeout(() => {
      if (this.url.includes('/api/sessions/events')) {
        this.onmessage?.({
          data: JSON.stringify({
            type: 'snapshot',
            epoch: 'e1',
            revision: 1,
            reason: 'connected',
            heartbeatDetected: true,
            sessions: diskSessions.map((s) => ({
              ...s,
              path: s.filePath ?? '',
              projectDir: s.cwd,
              projectKey: s.cwd,
              projectName: s.cwd.split('/').filter(Boolean).pop() ?? s.cwd,
              firstMessage: s.title ?? '',
              latestMessage: s.title ?? '',
              telemetry: {
                startedAt: s.seenAt,
                completedTurns: 1,
                tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30, contextTokens: 10 },
                phase: { category: 'wait', substate: 'wait_user', since: s.seenAt, interactionKind: 'idle' },
                tmuxPane: null,
              },
              created: s.seenAt,
              modified: s.seenAt,
              size: 100,
              format: 'pi',
              model: s.model ? `${s.model.provider}/${s.model.modelId}` : null,
              activity: null,
            })),
          }),
        })
      }
    }, 0)
  }
  close() {}
}

let diskSessions: SessionEntityFixture[] = []
let posts: Array<{ path: string; body: Record<string, unknown> }> = []

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('pi-manager.home', HOME.path)
  useAppStore.setState({ homePath: HOME.path, homeValid: true, homeChecking: false, homeError: null, homes: [HOME] })
  EventSourceStub.all = []
  diskSessions = []
  posts = []

  ;(globalThis as { EventSource?: unknown }).EventSource = EventSourceStub

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input.toString()
    const parsed = new URL(raw, 'http://localhost')
    const path = parsed.pathname
    const method = (init?.method ?? 'GET').toUpperCase()

    if (method === 'GET' && path === '/api/homes') {
      return respond({ homes: [HOME] })
    }
    if (method === 'GET' && path === '/api/homes/defaults') {
      return respond({ default: HOME.path })
    }
    if (method === 'GET' && path === '/api/homes/check') {
      return respond({ ok: true, home: HOME.path })
    }
    if (method === 'GET' && path === '/api/homes/runtime-profile') {
      return respond({
        homeId: HOME.id,
        revision: 1,
        models: {
          candidates: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4', reasoning: true }],
          default: 'anthropic/claude-sonnet-4',
          defaultThinkingLevel: 'medium',
          isScoped: false,
          scopeWarnings: [],
          thinkingLevelPins: {},
        },
        subagents: [],
        cwdDefault: '/tmp/default-proj',
        sessionsRoot: HOME.sessionsRoot,
        catalog: { fetchedAt: NOW },
      })
    }
    if (method === 'GET' && path === '/api/sessions') {
      return respond({
        epoch: 'e1',
        revision: 1,
        sessions: diskSessions,
        heartbeatDetected: true,
      })
    }
    if (method === 'POST' && path === '/api/sessions') {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {}
      posts.push({ path, body })
      const created: SessionEntityFixture = {
        ...WEB_SESSION,
        id: 'sess-created-1',
        cwd: String(body.cwd ?? '/tmp/default-proj'),
        filePath: null,
        persistence: 'memory',
      }
      diskSessions = [created, ...diskSessions]
      return respond({ session: created })
    }
    if (method === 'POST' && path.endsWith('/evict')) {
      posts.push({ path, body: {} })
      return respond({ ok: true })
    }
    return respond({})
  }) as typeof fetch
})

let container: HTMLDivElement | null = null
let root: Root | null = null

afterEach(async () => {
  if (root) {
    await act(async () => {
      root?.unmount()
    })
  }
  root = null
  container?.remove()
  container = null
})

async function settle(ms = 20): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

async function waitFor(predicate: () => boolean, tries = 40): Promise<void> {
  for (let i = 0; i < tries && !predicate(); i++) await settle(10)
  expect(predicate()).toBe(true)
}

function visible(selector: string): Element | null {
  for (const el of container?.querySelectorAll(selector) ?? []) {
    if (!(el as HTMLElement).closest('[hidden]')) return el
  }
  return null
}

function mount(
  apiBaseUrl = '',
  host?: NonNullable<Parameters<typeof createPiModule>[0]>['host'],
) {
  const mod = createPiModule({ apiBaseUrl, storageKey: 'test.pi', host })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  const Provider = mod.Provider!
  const Sidebar = mod.Sidebar!
  const Workspace = mod.Workspace!
  const Status = mod.context!.Status!
  act(() => {
    root?.render(
      <WorkspaceProvider>
        <Provider>
          <Sidebar collapsed={false} collapse={() => {}} expand={() => {}} />
          <Workspace />
          <Status />
        </Provider>
      </WorkspaceProvider>,
    )
  })
  return mod
}

describe('Pi Web 模块（CLI TUI 复用版）', () => {
  test('模块契约与空态启动器：默认回落 defaultCwd，点击启动新 TUI 会话并挂载终端面板', async () => {
    const mod = mount()
    expect(mod.id).toBe('pi')
    expect(mod.keepMounted).toBe(true)
    expect(typeof mod.commands.openSession).toBe('function')

    await waitFor(() => Boolean(visible('.pi-tui-empty-card')))
    expect(visible('.pi-tui-cwd-path')?.textContent).toBe('/tmp/default-proj')

    const startBtn = visible('.pi-tui-empty-actions .pi-tui-primary-btn') as HTMLButtonElement | null
    expect(startBtn).not.toBeNull()
    expect(startBtn?.textContent).toContain('/tmp/default-proj')

    await act(async () => {
      startBtn?.click()
    })

    await waitFor(() => posts.some((p) => p.path === '/api/sessions'))
    expect(posts[0]?.body.cwd).toBe('/tmp/default-proj')
    await waitFor(() => Boolean(visible('.pi-tui-pane')))
  })

  test('外部终端会话：点击展示只读观察卡片，受保护不可直接抢占', async () => {
    diskSessions = [EXTERNAL_SESSION]
    mount()

    await waitFor(() => Boolean(container?.querySelector('.session-list')?.textContent?.includes('外部终端会话任务')))
    const row = Array.from(container?.querySelectorAll('.session-list *') ?? []).find(
      (el) => el.textContent === '外部终端会话任务',
    ) as HTMLElement | undefined
    expect(row).toBeDefined()
    await act(async () => {
      row?.click()
    })

    await waitFor(() => Boolean(visible('.pi-tui-external-card')))
    const card = visible('.pi-tui-external-card')!
    expect(card.textContent).toContain('外部终端会话 · 只读观察')
    expect(card.textContent).toContain('PID 999')
    expect(visible('.pi-tui-pane')).toBeNull()
  })

  test('Web 发起的会话：点击或 openSession 命令直接挂载 xterm TUI 面板', async () => {
    diskSessions = [WEB_SESSION]
    const mod = mount()

    await waitFor(() => Boolean(container?.querySelector('.session-list')?.textContent?.includes('Web TUI 会话')))
    act(() => {
      mod.commands.openSession({ sessionId: WEB_SESSION.id, cwd: WEB_SESSION.cwd })
    })

    await waitFor(() => Boolean(visible('.pi-tui-pane')))
    expect(visible('.pi-tui-shortcuts')).not.toBeNull()
  })

  test('切换配置页再返回，TUI 面板保持挂载不丢失终端状态', async () => {
    diskSessions = [WEB_SESSION]
    const mod = mount()

    await waitFor(() => Boolean(container?.querySelector('.session-list')?.textContent?.includes('Web TUI 会话')))
    act(() => {
      mod.commands.openSession({ sessionId: WEB_SESSION.id, cwd: WEB_SESSION.cwd })
    })
    await waitFor(() => Boolean(visible('.pi-tui-pane')))

    const configBtn = container?.querySelector('button[aria-label="配置"]') as HTMLButtonElement | null
    expect(configBtn).not.toBeNull()
    await act(async () => {
      configBtn?.click()
    })
    await waitFor(() => visible('.pi-tui-pane') === null)
    // TUI 面板仍在 DOM 中（只是父容器 hidden），保持终端状态
    expect(container?.querySelector('.pi-tui-pane')).not.toBeNull()
  })

  test('注入 fs-web 选中订阅时统一跟随 fs-web 目录，不再提供独立 cwd 选择弹窗', async () => {
    let selectedUri: string | null = 'file:///data/dev/fs-proj'
    const listeners = new Set<(uri: string | null) => void>()
    mount('', {
      getSelectedLocation: () => selectedUri,
      subscribeSelectedLocation: (fn) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    })

    await waitFor(() => Boolean(visible('.pi-tui-empty-card')))
    expect(visible('.pi-tui-cwd-path')?.textContent).toBe('/data/dev/fs-proj')
    expect(visible('button.pi-tui-cwd-pill')).toBeNull()

    act(() => {
      selectedUri = 'file:///data/dev/another-proj'
      for (const fn of listeners) fn(selectedUri)
    })
    await waitFor(() => visible('.pi-tui-cwd-path')?.textContent === '/data/dev/another-proj')
  })
})

describe('resolvePiCwdFromUri', () => {
  test('file:// 变绝对路径，ssh:// 原样保留供服务端远程启动，空值返回 null', () => {
    expect(resolvePiCwdFromUri('file:///data/dev/ursi-flow')).toEqual({ cwd: '/data/dev/ursi-flow', isRemote: false })
    expect(resolvePiCwdFromUri('ssh://maco/data/dev/ursi-flow')).toEqual({
      cwd: 'ssh://maco/data/dev/ursi-flow',
      isRemote: true,
    })
    expect(resolvePiCwdFromUri(null)).toEqual({ cwd: null, isRemote: false })
  })
})
