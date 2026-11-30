// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import { createPiModule } from './module'

/**
 * 模块装配测试：一个侧栏（仅活跃会话）、一个对话页、一个配置页、一份 home。
 */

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
  sources: ['default'],
  valid: true,
  sessionsRoot: '/tmp/pi-home/sessions',
  skills: 1,
  agents: 1,
  mcpServers: 0,
  packages: 0,
  hasModels: true,
  hasAuth: true,
}

const SESSION: SessionEntityFixture = {
  id: 'sess-1',
  state: 'discovered',
  kind: 'chat',
  filePath: '/tmp/pi-home/sessions/sess-1.jsonl',
  cwd: '/tmp/proj',
  title: '修一个 bug',
  persistence: 'file',
  parentFile: null,
  originated: null,
  seenAt: NOW,
  origin: { kind: 'home', homeId: HOME.id, homePath: HOME.path },
  disk: null,
  runtimes: [{ origin: 'process', status: 'running', host: 'other', pid: 999, updatedAt: NOW }],
  model: null,
  error: null,
  capabilities: { canLoad: true, canTurn: false, canEvict: false, canDelete: true, canContinue: true, occupied: false },
}

class EventSourceStub {
  static all: EventSourceStub[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    EventSourceStub.all.push(this)
    esOpened.push(url)
    setTimeout(() => {
      esFrames.push(this.onmessage ? 'sent' : 'no-handler')
      this.onmessage?.({ data: JSON.stringify({ type: 'state' }) })
    }, 0)
  }
  close() {}
  static collection(): EventSourceStub | undefined {
    return EventSourceStub.all.filter((s) => s.url.includes('/api/sessions/events')).at(-1)
  }
}

let esOpened: string[] = []
let esFrames: string[] = []
let diskSessions: SessionEntityFixture[] = []
let gets: string[] = []
let posts: Array<{ path: string; body: Record<string, unknown> }> = []
let runtimeReply: 'ok' | 'forked' | 'cwd_missing' = 'ok'

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function chatOf(entity: SessionEntityFixture, state: string) {
  return {
    sessionId: entity.id,
    home: HOME.path,
    cwd: entity.cwd,
    model: null,
    thinkingLevel: null,
    sessionFile: entity.filePath,
    name: entity.title,
    state,
    isStreaming: false,
    partial: '',
    partialThinking: '',
    pendingCount: 0,
    error: null,
    startedAt: 1,
    updatedAt: 1,
  }
}

beforeEach(() => {
  gets = []
  posts = []
  esOpened = []
  esFrames = []
  EventSourceStub.all = []
  runtimeReply = 'ok'
  diskSessions = [SESSION]
  localStorage.clear()
  ;(globalThis as { EventSource?: unknown }).EventSource = EventSourceStub
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    const parsed = new URL(url, 'http://localhost')
    const path = parsed.pathname.replace(/^\/api\/pi/, '')
    const method = init?.method ?? 'GET'
    if (method === 'GET') gets.push(path)
    if (method === 'POST' && path === '/api/sessions') {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      posts.push({ path, body })
      const created = { ...SESSION, id: 'sess-new', filePath: null, title: null, persistence: 'memory', cwd: String(body.cwd) }
      return respond({ session: created, chat: chatOf(created, 'idle') })
    }
    if (method === 'POST' && /\/api\/sessions\/[^/]+\/runtime$/.test(path)) {
      posts.push({ path, body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> })
      if (runtimeReply === 'cwd_missing') {
        return new Response(
          JSON.stringify({ error: { code: 'cwd_missing', message: '目录没了', details: { cwd: '/tmp/proj' } } }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        )
      }
      diskSessions = diskSessions.map((row) =>
        row.id === SESSION.id
          ? { ...row, state: 'ready', runtimes: [{ origin: 'local', status: 'idle', host: '', pid: 1, updatedAt: 1 }] }
          : row,
      )
      if (runtimeReply === 'forked') {
        const fork: SessionEntityFixture = {
          ...SESSION,
          id: 'sess-new',
          title: null,
          state: 'ready',
          runtimes: [{ origin: 'local', status: 'idle', host: '', pid: 1, updatedAt: 1 }],
        }
        diskSessions = [...diskSessions, fork]
        return respond({ session: fork, forked: true })
      }
      return respond({
        session: { ...SESSION, state: 'ready', runtimes: [{ origin: 'local', status: 'idle', host: '', pid: 1, updatedAt: 1 }] },
        forked: false,
      })
    }
    if (method === 'POST' && /\/api\/sessions\/[^/]+\/evict$/.test(path)) {
      posts.push({ path, body: {} })
      diskSessions = diskSessions.filter((row) => row.id !== SESSION.id)
      return respond({ ok: true })
    }
    if (method === 'POST' && /\/api\/sessions\/[^/]+\/turn$/.test(path)) {
      posts.push({ path, body: JSON.parse(String(init?.body)) as Record<string, unknown> })
      return respond({ disposition: 'started' })
    }
    if (path === '/api/homes') return respond({ homes: [HOME] })
    if (path === '/api/homes/check') return respond({ home: HOME.path, valid: true })
    if (path === '/api/homes/defaults') return respond({ default: HOME.path, discovered: [HOME] })
    if (path === '/api/homes/runtime-profile') {
      return respond({
        homeId: HOME.id,
        revision: 1,
        models: {
          candidates: [],
          default: null,
          defaultThinkingLevel: null,
          isScoped: false,
          scopeWarnings: [],
          thinkingLevelPins: {},
        },
        subagents: [],
        cwdDefault: '/tmp',
        sessionsRoot: HOME.sessionsRoot,
        catalog: { fetchedAt: null },
      })
    }
    if (path === '/api/sessions') {
      return respond({
        epoch: 'e',
        revision: 1,
        sessions: diskSessions,
        heartbeatDetected: true,
      })
    }
    if (/\/api\/sessions\/[^/]+\/trajectory$/.test(path)) {
      return new Response('', { status: 200, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    }
    if (path === '/api/config/general') {
      return respond({
        revision: 'r1',
        managed: { defaultTools: [], codemode: null, showCacheMissNotices: null },
        unmanagedKeys: [],
        builtinTools: [],
        builtinToolNames: [],
        resolvedTools: [],
        isWindows: false,
        powerShellEnabled: null,
      })
    }
    return respond({})
  }) as typeof fetch
})

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const MODULE = createPiModule({ apiBaseUrl: '/api/pi', storageKey: 'test.pi' })

function Inner({ collapsed }: { collapsed: boolean }) {
  const Provider = MODULE.Provider
  const body = (
    <>
      <MODULE.Sidebar collapsed={collapsed} collapse={() => undefined} expand={() => undefined} />
      <MODULE.Workspace />
    </>
  )
  return Provider ? <Provider>{body}</Provider> : body
}

function Harness({ collapsed = false }: { collapsed?: boolean }) {
  return (
    <WorkspaceProvider>
      <Inner collapsed={collapsed} />
    </WorkspaceProvider>
  )
}

const visible = (selector: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`.pi-workspace-page:not([hidden]) ${selector}`)

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await new Promise((done) => setTimeout(done, ms))
  })
}

async function waitFor(predicate: () => boolean, tries = 40): Promise<void> {
  for (let i = 0; i < tries && !predicate(); i++) await settle(5)
  expect(predicate()).toBe(true)
}

function groupHead(): HTMLElement {
  return container.querySelector('.sb-row.session-group') as HTMLElement
}

async function pickSession(): Promise<HTMLElement> {
  await waitFor(() => container.querySelector('.session-item') !== null)
  return container.querySelector('.session-item') as HTMLElement
}

function nativeSetValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Pi Web 模块', () => {
  test('侧栏默认只显示活跃会话（无外框头、无折叠箭头），Pi home 默认隐藏可按需展开', async () => {
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    expect(container.querySelector('.ws-section-head')).toBeNull()
    expect(container.querySelector('.pi-sidebar-homes')).toBeNull()
    expect(container.querySelector('.root-label')?.textContent).toBe('活跃会话')
    expect(container.querySelector('.time-filter')).toBeNull()
    expect(container.querySelector('.session-chain-toggle')).toBeNull()
    expect(container.querySelector('.session-children')).toBeNull()
    expect(container.querySelector('.sb-chevron')).toBeNull()
    expect(container.querySelector('.session-list')).not.toBeNull()
    const foot = container.querySelector('.pi-sidebar-foot')
    expect(foot?.textContent).toContain('新对话')
    expect(foot?.querySelector('[aria-label="配置"]')).not.toBeNull()
    const homeToggle = foot?.querySelector('.pi-home-toggle') as HTMLButtonElement | null
    expect(homeToggle?.textContent).toBe('默认')
    expect(container.querySelector('[role="tablist"]')).toBeNull()

    await act(async () => homeToggle!.click())
    await settle()
    expect(container.querySelector('.pi-sidebar-homes')).not.toBeNull()
    expect(container.textContent).toContain('Pi home')
  })

  test('活跃会话优先展示心跳 firstMessage 或可读兜底，不直接展示原始会话 id', async () => {
    diskSessions = [
      { ...SESSION, id: 'uuid-raw-1', title: null, firstMessage: '排查心跳可读标题' } as SessionEntityFixture & { firstMessage: string },
      { ...SESSION, id: 'uuid-raw-2', filePath: '/tmp/pi-home/sessions/uuid-raw-2.jsonl', title: null },
    ]
    await act(async () => root.render(<Harness />))
    await waitFor(() => container.querySelectorAll('.session-item').length === 2)
    const texts = [...container.querySelectorAll('.session-item .sb-label')].map((el) => el.textContent ?? '')
    expect(texts).toContain('排查心跳可读标题')
    expect(texts).toContain('新会话')
    expect(texts.some((t) => t.includes('uuid-raw-'))).toBe(false)
  })

  test('界面发起的会话带来源徽标，CLI 起的会话不带', async () => {
    diskSessions = [
      { ...SESSION, originated: 'web' },
      {
        ...SESSION,
        id: 'sess-cli',
        filePath: '/tmp/pi-home/sessions/sess-cli.jsonl',
        title: '命令行开始的一条',
        cwd: '/tmp/cli-proj',
      },
    ]
    await act(async () => root.render(<Harness />))
    await waitFor(() => container.querySelectorAll('.session-item').length === 2)
    const rows = [...container.querySelectorAll('.session-item')]
    const webRow = rows.find((item) => item.textContent?.includes('修一个 bug'))
    const cliRow = rows.find((item) => item.textContent?.includes('命令行开始的一条'))
    expect(webRow?.querySelector('.piorigin-badge')).not.toBeNull()
    expect(webRow?.querySelector('.piorigin-badge')?.getAttribute('aria-label')).toBe('从 pi-web 界面发起')
    expect(cliRow?.querySelector('.piorigin-badge')).toBeNull()
  })

  test('工作区默认是空对话页，点配置进配置页，返回回到空对话页', async () => {
    await act(async () => root.render(<Harness />))
    await waitFor(() => visible('.pichat-bar-title') !== null)
    expect(visible('.pichat-bar-title')?.textContent).toBe('新对话')

    const configButton = [...container.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '配置')
    expect(configButton).toBeDefined()
    await act(async () => configButton!.click())
    await waitFor(() => container.querySelector('.pi-config-page') !== null)
    expect(container.querySelector('.pi-config-page')?.closest('[hidden]')).toBeNull()

    const back = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('返回'))
    await act(async () => back!.click())
    await settle()
    expect(visible('.pichat-bar-title')?.textContent).toBe('新对话')
  })

  test('点侧栏会话直接进对话页、装配运行时、没有轨迹按钮；右键不再重复给继续会话', async () => {
    await act(async () => root.render(<Harness />))
    const item = await pickSession()
    await act(async () => item.click())
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '修一个 bug')
    await waitFor(() => visible('.pichat-composer') !== null)
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/runtime'])
    expect(visible('.pichat-bar-actions')?.textContent).not.toContain('轨迹')

    await act(async () =>
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })),
    )
    await settle()
    const menuText = container.querySelector('.sb-menu')?.textContent ?? ''
    expect(menuText).not.toContain('继续会话')
    expect(menuText).not.toContain('打开')
    expect(menuText).toContain('复制会话 ID')
    expect(menuText).toContain('释放运行时')
  })

  test('空对话页无活跃会话时回落 defaultCwd 可直接发首条消息；选组可覆盖 cwd', async () => {
    diskSessions = []
    await act(async () => root.render(<Harness />))
    await waitFor(() => visible('.pichat-textarea') !== null)
    expect(visible('.pichat-bar-meta')?.textContent).toBe('/tmp')

    const textarea = visible('.pichat-textarea') as HTMLTextAreaElement
    const composer = visible('.pichat-composer')
    await act(async () => {
      nativeSetValue(textarea, '你好')
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()

    expect(posts).toHaveLength(2)
    expect(posts[0]?.body).toMatchObject({ home: HOME.path, cwd: '/tmp' })
    expect(posts[1]?.path).toBe('/api/sessions/sess-new/turn')
    expect(visible('.pichat-composer')).toBe(composer)
    expect(visible('.pichat-bar-title')?.textContent).not.toBe('新对话')
  })

  test('被占用的会话：点击进入不装配，发首条消息才装配并在分叉上续接', async () => {
    diskSessions = [
      {
        ...SESSION,
        capabilities: { ...SESSION.capabilities, occupied: true },
      },
    ]
    runtimeReply = 'forked'
    await act(async () => root.render(<Harness />))
    const item = await pickSession()
    await act(async () => item.click())
    await settle(80)
    await settle()

    expect(posts).toHaveLength(0)
    expect(visible('.pichat-banner')?.textContent).toContain('分叉上续接')
    expect(visible('.pichat-composer')).not.toBeNull()

    await waitFor(() => visible('.pichat-textarea') !== null)
    const textarea = visible('.pichat-textarea') as HTMLTextAreaElement
    await act(async () => {
      nativeSetValue(textarea, '你好')
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()

    expect(posts).toHaveLength(2)
    expect(posts[0]?.path).toBe('/api/sessions/sess-1/runtime')
    expect(posts[1]?.path).toBe('/api/sessions/sess-new/turn')
  })

  test('续接：原目录没了报红条带原路径，重选目录再发就带上 cwd', async () => {
    runtimeReply = 'cwd_missing'
    await act(async () => root.render(<Harness />))
    const item = await pickSession()
    await act(async () => item.click())
    await waitFor(() => visible('.pichat-textarea') !== null)
    await settle(40)
    posts = []

    let again = visible('.pichat-textarea') as HTMLTextAreaElement
    await act(async () => {
      nativeSetValue(again, '继续')
      again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/runtime'])
    expect(visible('.pichat-banner.is-error')?.textContent).toContain('/tmp/proj')

    runtimeReply = 'forked'
    posts = []
    await act(async () => groupHead().click())
    await settle()
    again = visible('.pichat-textarea') as HTMLTextAreaElement
    await act(async () => {
      nativeSetValue(again, '继续')
      again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()
    expect(posts[0]?.body).toEqual({ cwd: '/tmp/proj' })
    expect(visible('.pichat-banner.is-error')).toBeNull()
    expect(posts[1]?.path).toBe('/api/sessions/sess-new/turn')
  })

  test('对话流保留 Outline 与工具汇聚折叠；释放运行时后回到空对话页', async () => {
    await act(async () => root.render(<Harness />))
    const item = await pickSession()
    await act(async () => item.click())
    await waitFor(() => visible('.pichat-composer') !== null)
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/runtime'])
    expect(esOpened.some((url) => url.includes('/api/sessions/sess-1/events'))).toBe(true)
    expect(visible('.pichat-bar .pichat-state')?.textContent).toBe('空闲')
    expect(visible('.viewer-toolbar')).toBeNull()

    await settle(10)
    const sessionStream = EventSourceStub.all.filter((s) => s.url.includes('/api/sessions/sess-1/events')).at(-1)!
    const sampleJsonl = [
      JSON.stringify({ type: 'session', version: 3, id: 'sess-1', cwd: '/tmp/proj' }),
      JSON.stringify({
        type: 'message',
        id: 'u1',
        parentId: 'sess-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: '排查问题' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'a.ts' } }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'r1',
        parentId: 'a1',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'content-a' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a2',
        parentId: 'r1',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'npm test' } }],
        },
      }),
      JSON.stringify({
        type: 'message',
        id: 'r2',
        parentId: 'a2',
        timestamp: '2026-01-01T00:00:04.000Z',
        message: { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: 'all pass' }] },
      }),
      JSON.stringify({
        type: 'message',
        id: 'a3',
        parentId: 'r2',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '排查完毕' }],
          usage: { input: 120, output: 80 },
          durationMs: 3000,
        },
      }),
    ].join('\n') + '\n'
    await act(async () => {
      sessionStream.onmessage?.({ data: JSON.stringify({ type: 'transcript', jsonl: sampleJsonl }) })
      sessionStream.onmessage?.({ data: JSON.stringify({ type: 'delta', text: '正在输出的分析结果' }) })
    })
    await settle()
    expect(visible('.reading-outline')).not.toBeNull()
    expect(visible('.viewer-toolbar')).toBeNull()
    expect(visible('.reading-thread .pichat-live-stream')?.textContent).toContain('正在输出的分析结果')
    expect(visible('.reading-thread .pichat-stream-tokens')?.textContent).toBe('↓ 9')
    expect(visible('.reading-usage-tps')?.textContent).toBe('26.7 t/s')

    const groups = container.querySelectorAll('.pi-workspace-page:not([hidden]) .pichat-tool-group')
    expect(groups).toHaveLength(1)
    const groupHeadButton = visible('.pichat-tool-group-head') as HTMLButtonElement
    expect(groupHeadButton?.getAttribute('aria-expanded')).toBe('false')
    expect(visible('.pichat-tool-group-list')).toBeNull()

    await act(async () => groupHeadButton.click())
    await settle()
    expect(visible('.pichat-tool-group-list')).not.toBeNull()
    const toolItems = container.querySelectorAll<HTMLButtonElement>(
      '.pi-workspace-page:not([hidden]) .pichat-tool-item-head',
    )
    expect(toolItems).toHaveLength(2)
    await act(async () => toolItems[0]!.click())
    await settle()
    expect(visible('.pichat-tool-detail-panel')?.textContent).toContain('content-a')

    const collectionStream = EventSourceStub.collection()!
    await act(async () =>
      collectionStream.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          epoch: 'e',
          revision: Date.now(),
          reason: 'connected',
          heartbeatDetected: true,
          sessions: diskSessions,
        }),
      }),
    )
    await settle()
    await act(async () =>
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })),
    )
    await settle()
    const evict = [...container.querySelectorAll<HTMLElement>('.sb-menu-item')].find((b) =>
      b.textContent?.includes('释放运行时'),
    )
    expect(evict?.hasAttribute('disabled')).toBe(false)
    posts = []
    await act(async () => evict?.click())
    await settle()
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/evict'])
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '新对话')
  })

  test('折叠态只留一条可点击窄条，带 home 名', async () => {
    await act(async () => root.render(<Harness collapsed />))
    await settle()
    await settle()
    const rail = container.querySelector('.ws-section-rail') as HTMLElement
    expect(rail).not.toBeNull()
    expect(rail.textContent).toContain('Pi')
    expect(rail.getAttribute('aria-label')).toContain('默认')
    expect(container.querySelector('.pi-sidebar')).toBeNull()
  })

  test('home 记忆写在同一个前缀下', async () => {
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    expect(localStorage.getItem('pi-manager.home')).toBe(HOME.path)
  })

  test('未落盘的外部占用会话进入页面时不请求 trajectory 与 facts', async () => {
    diskSessions = [
      {
        ...SESSION,
        id: 'sess-unpersisted',
        filePath: null,
        persistence: 'memory',
        title: '刚启动的 TUI',
        capabilities: { ...SESSION.capabilities, occupied: true },
      },
    ]
    await act(async () => root.render(<Harness />))
    const findRow = () =>
      [...container.querySelectorAll('.sb-row')].find((el) => el.textContent?.includes('刚启动的 TUI'))
    await waitFor(() => Boolean(findRow()))
    const item = findRow()!
    gets = []
    await act(async () => (item as HTMLElement).click())
    await settle()
    await settle()
    expect(gets.some((path) => path.includes('/trajectory') || path.includes('/facts'))).toBe(false)
    expect(visible('.pichat-banner')?.textContent).toContain('还没有消息落盘')
  })
})
