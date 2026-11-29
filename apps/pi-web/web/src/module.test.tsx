// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import { createPiModule } from './module'
import { clearCachedTrajectory } from './views/thread/useTrajectory'

/**
 * 模块装配测试：一个侧栏、一个会话页、一个配置页、一份 home。
 *
 * 只验证装配（不测各页面内部的业务），因为它覆盖的是最容易出错的地方：
 * Provider 嵌套顺序、home 真源、侧栏合一、会话入口与路由键唯一。
 */

/** 近期时间：默认只看今天，行要落在今天才不被日期筛掉。 */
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
  /** 'web' 是从 pi-web 界面发起，null 是未知（CLI 起头）。 */
  originated: 'web' | null
  seenAt: number
  origin: { kind: string; homeId: string; homePath: string }
  disk: {
    size: number
    mtime: number
    format: string
    messageCount: number
    firstMessage: string
    createdAt: number
    updatedAt: number
    projectKey: string
    projectName: string
    projectDir: string
  }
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

/** 侧栏里的一条会话：有 id、有文件、有 cwd。 */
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
  seenAt: 1,
  origin: { kind: 'home', homeId: HOME.id, homePath: HOME.path },
  disk: {
    size: 10,
    mtime: 1,
    format: 'pi',
    messageCount: 0,
    firstMessage: '',
    createdAt: 1,
    updatedAt: NOW,
    projectKey: '/tmp/proj',
    projectName: 'proj',
    projectDir: '/tmp/proj',
  },
  runtimes: [],
  model: null,
  error: null,
  capabilities: { canLoad: true, canTurn: false, canEvict: false, canDelete: true, canContinue: true, occupied: false },
}

/** jsdom 没有 EventSource：给一个只够 ChatProvider 挂回调的桩。集合流那条留给用例手动推帧。 */
class EventSourceStub {
  static all: EventSourceStub[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    EventSourceStub.all.push(this)
    // 服务端首帧：ChatProvider 等它握上手才发首条消息。
    esOpened.push(url)
    setTimeout(() => {
      esFrames.push(this.onmessage ? 'sent' : 'no-handler')
      this.onmessage?.({ data: JSON.stringify({ type: 'state' }) })
    }, 0)
  }
  close() {}
  /** 当前活着的集合流：给集合帧用。 */
  static collection(): EventSourceStub | undefined {
    return EventSourceStub.all.filter((s) => s.url.includes('/api/sessions/events')).at(-1)
  }
}
let esOpened: string[] = []
let esFrames: string[] = []
/** 续聊成功过的会话 id：此后 state=live 的清单里有它。 */
let assembled: string[] = []
/** 磁盘清单默认只有 SESSION；需要别的清单的用例在渲染前替换它。 */
let diskSessions: typeof SESSION[] = []

let posts: Array<{ path: string; body: Record<string, unknown> }> = []
/** 续接接口怎么回：默认装配成功；用例可换成 409 cwd_missing 或 forked。 */
let runtimeReply: 'ok' | 'forked' | 'cwd_missing' = 'ok'

function respond(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

let calls: string[] = []

beforeEach(() => {
  calls = []
  posts = []
  esOpened = []
  esFrames = []
  EventSourceStub.all = []
  assembled = []
  runtimeReply = 'ok'
  diskSessions = [SESSION]
  clearCachedTrajectory()
  localStorage.clear()
  ;(globalThis as { EventSource?: unknown }).EventSource = EventSourceStub
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.toString()
    calls.push(url)
    const parsed = new URL(url, 'http://localhost')
    const path = parsed.pathname.replace(/^\/api\/pi/, '')
    const method = init?.method ?? 'GET'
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
      assembled.push(SESSION.id)
      // 真实服务端装配后会推一帧 upserted：这里直接改磁盘清单，下一次拉列表就带本进程运行时。
      diskSessions = diskSessions.map((row) =>
        row.id === SESSION.id
          ? { ...row, state: 'ready', runtimes: [{ origin: 'local', status: 'idle', host: '', pid: 1, updatedAt: 1 }] }
          : row,
      )
      if (runtimeReply === 'forked') {
        // 真实服务端分叉后返回的是新会话实体：新 id，装配运行时挂在它身上。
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
      assembled = assembled.filter((id) => !path.includes(id))
      diskSessions = diskSessions.map((row) => (row.id === SESSION.id ? { ...row, state: 'discovered', runtimes: [] } : row))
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
      // 本进程装配过的（state=live）与磁盘清单分开回：侧栏的「释放运行时」按前者决定可用。
      const live = parsed.searchParams.get('state') === 'live'
      return respond({
        epoch: 'e',
        revision: 1,
        sessions: live ? assembled : diskSessions,
        pendingDetails: 0,
        truncated: false,
        heartbeatDetected: false,
      })
    }
    if (/\/api\/sessions\/[^/]+\/trajectory\/index$/.test(path)) {
      // 测试桩没有文件：回一个空索引，轨迹页走空态提示
      return respond({ sessionId: '', revision: '0.0', len: 0, lines: [], turns: [] })
    }
    if (/\/api\/sessions\/[^/]+\/trajectory\/range$/.test(path)) return new Response('', { status: 200 })
    if (path === '/api/sessions/prefs') return respond({ pinnedProjects: [] })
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

/** ChatProvider 眼里的会话运行时：实体投影。 */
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

/** 外壳里挂载：Provider 只包内容，选中上下文来自 WorkspaceProvider。 */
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

/** 当前可见工作区页面内的查询：轨迹页与对话页各一个实例，隐藏的那个不算。 */
const visible = (selector: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`.pi-workspace-page:not([hidden]) ${selector}`)

async function settle(ms = 0): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await new Promise((done) => setTimeout(done, ms))
  })
}

/** 等到页面真正挂载：SessionThread 是 lazy 的，首次要一轮微任务。 */
async function waitFor(predicate: () => boolean, tries = 40): Promise<void> {
  for (let i = 0; i < tries && !predicate(); i++) await settle(5)
  expect(predicate()).toBe(true)
}

/** 项目组的组头行：点它把它设为当前目录。 */
function groupHead(): HTMLElement {
  return container.querySelector('.sb-row.session-group') as HTMLElement
}

/** 项目组默认折叠：点箭头展开后取第一条会话行。 */
async function expandAndPick(): Promise<HTMLElement> {
  const caret = container.querySelector('.sb-chevron') as HTMLElement
  await act(async () => caret.click())
  await settle()
  const item = container.querySelector('.session-item') as HTMLElement
  expect(item).not.toBeNull()
  return item
}

/** React 受控 textarea 要走原生 setter 再派发 input 事件，直接改 value 不会触发 onChange。 */
function nativeSetValue(input: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('Pi Web 模块', () => {
  test('一个侧栏：home 清单、目录行、会话列表、底部新对话与配置', async () => {
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    const text = container.textContent ?? ''
    expect(text).toContain('Pi home')
    // 目录行只是展示：根目录锁死为 home 的 sessions/，没有「切换」入口。
    expect(container.querySelector('.root-label')?.textContent).toContain('pi-home/sessions')
    expect(container.querySelector('.root-button')).toBeNull()
    expect(container.querySelector('.session-list')).not.toBeNull()
    const foot = container.querySelector('.pi-sidebar-foot')
    expect(foot?.textContent).toContain('新对话')
    // 配置按钮只显示齿轮图标，无障碍语义在 aria-label 上。
    expect(foot?.querySelector('[aria-label="配置"]')).not.toBeNull()
    // 三段切换不再存在。
    expect(container.querySelector('[role="tablist"]')).toBeNull()
  })

  test('分叉链在侧栏缩进挂树：父行有折叠按钮，活链默认展开', async () => {
    const parentPath = '/tmp/pi-home/sessions/2026-01-01T00-00-00-000Z_01a20000-0000-7000-8000-0000000000aa.jsonl'
    diskSessions = [
      { ...SESSION, id: 'child', filePath: '/tmp/pi-home/sessions/child.jsonl', title: '子会话', parentFile: parentPath, runtimes: [{ origin: 'process', status: 'running', host: 'h', pid: 1, updatedAt: 1 }] },
      { ...SESSION, id: '01a20000-0000-7000-8000-0000000000aa', filePath: parentPath, title: '父会话', parentFile: null },
    ]
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    // 组默认折叠（无选中会话）：点组头展开后链才可见。
    const groupHead = container.querySelector('.session-group')
    expect(groupHead).not.toBeNull()
    await act(async () => {
      groupHead?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    })
    await settle()
    // 子行挂在子树容器里，父行带折叠按钮且链强制展开（子会话有运行态）。
    expect(container.querySelector('.session-children')).not.toBeNull()
    expect(container.querySelector('.session-children')?.textContent).toContain('子会话')
    const toggle = container.querySelector('.session-chain-toggle[aria-expanded="true"]')
    expect(toggle).not.toBeNull()
    // 平铺的散行没有折叠按钮。
    expect(container.textContent).toContain('父会话')
  })

  test('默认只看今天：几天前的会话被筛掉，活着的会话豁免仍可见', async () => {
    const lastWeek = Date.now() - 7 * 24 * 3600_000
    diskSessions = [
      // SESSION 不存活且是一周前的：默认筛「今天」时应被筛掉。
      { ...SESSION, disk: { ...SESSION.disk, updatedAt: lastWeek, createdAt: lastWeek } },
      {
        ...SESSION,
        id: 'sess-alive',
        filePath: '/tmp/pi-home/sessions/sess-alive.jsonl',
        title: '别的进程开着',
        disk: { ...SESSION.disk, updatedAt: lastWeek, createdAt: lastWeek, projectKey: '/tmp/other', projectName: 'other', projectDir: '/tmp/other' },
        runtimes: [{ origin: 'process', status: 'idle', host: 'h', pid: 7, updatedAt: lastWeek }],
      },
    ]
    await act(async () => root.render(<Harness />))
    await waitFor(() => container.querySelectorAll('.session-group').length === 1)
    // 一周前的 SESSION 连组都没了，只剩存活豁免的那组。
    expect(container.querySelector('.session-list')?.textContent).not.toContain('/tmp/proj')
    const items = await expandAndPick().then((picked) => [picked])
    expect(items).toHaveLength(1)
    const alive = items.find((item) => item.textContent?.includes('别的进程开着'))
    expect(alive?.querySelector('.session-live-dot'), alive?.className).not.toBeNull()
  })

  test('界面发起的会话带来源徽标，CLI 起的会话不带', async () => {
    diskSessions = [
      { ...SESSION, originated: 'web' },
      {
        ...SESSION,
        id: 'sess-cli',
        filePath: '/tmp/pi-home/sessions/sess-cli.jsonl',
        title: '命令行开始的一条',
        disk: { ...SESSION.disk, projectKey: '/tmp/cli-proj', projectName: 'cli-proj', projectDir: '/tmp/cli-proj' },
      },
    ]
    await act(async () => root.render(<Harness />))
    await waitFor(() => container.querySelectorAll('.session-group').length === 2)
    // 两组都展开后逐行看：只有网页发的那行有徽标。
    const carets = container.querySelectorAll('.sb-chevron')
    for (const caret of carets) await act(async () => (caret as HTMLElement).click())
    await settle()
    const rows = [...container.querySelectorAll('.session-item')]
    const webRow = rows.find((item) => item.textContent?.includes('修一个 bug'))
    const cliRow = rows.find((item) => item.textContent?.includes('命令行开始的一条'))
    expect(webRow?.querySelector('.piorigin-badge')).not.toBeNull()
    expect(webRow?.querySelector('.piorigin-badge')?.getAttribute('aria-label')).toBe('从 pi-web 界面发起')
    expect(cliRow?.querySelector('.piorigin-badge')).toBeNull()
  })

  test('工作区默认是空会话页，点配置进配置页，返回回到空会话页', async () => {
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

  test('点行进轨迹页：只读、没有输入框、不装配运行时；右键有续接没有打开', async () => {
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    const item = await expandAndPick()
    await act(async () => item.click())
    await settle()
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '修一个 bug')
    expect(visible('.pichat-composer')).toBeNull()
    expect(container.querySelector('.session-item.is-active'), container.querySelector('.session-item')?.className).not.toBeNull()
    // 看历史不该装配运行时：没有发过续接请求，事件流也只开了会话集合那一条。
    expect(posts).toHaveLength(0)
    expect(esOpened).toHaveLength(1)
    // 测试桩没有文件：索引为空，轨迹页显示空态提示而不是报错；「续接」在顶栏右侧。
    await waitFor(() => visible('.pichat-thread')?.querySelector('.pichat-center') !== null)
    expect(visible('.pichat-thread')?.textContent).not.toContain('失败')
    expect(visible('.pichat-thread')?.textContent).not.toContain('读取会话')
    expect(visible('.pichat-bar-actions button.pichat-button')?.textContent).toBe('继续会话')
    expect(visible('.pichat-bar-actions button.pichat-button')?.hasAttribute('disabled')).toBe(false)

    await act(async () =>
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })),
    )
    await settle()
    const menuText = container.querySelector('.sb-menu')?.textContent ?? container.textContent ?? ''
    expect(menuText).not.toContain('打开')
    expect(menuText).toContain('继续会话')
    expect(menuText).toContain('释放运行时')
    // 没有本进程运行时：释放项禁用。
    const evict = [...container.querySelectorAll('.sb-menu-item')].find((b) => b.textContent?.includes('释放运行时'))
    expect(evict?.hasAttribute('disabled')).toBe(true)
  })

  test('空对话页发首条消息：原地建会话，页面不换、输入框不重挂；轨迹页续接后发消息只传 sessionId', async () => {
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    // 点组头行：翻转并把它设为当前目录。
    const groupHead = container.querySelector('.sb-row.session-group') as HTMLElement
    await act(async () => groupHead.click())
    await settle()

    // 对话页是 lazy 的，首次要一轮微任务。
    await waitFor(() => visible('.pichat-textarea') !== null)
    const textarea = visible('.pichat-textarea') as HTMLTextAreaElement
    const composer = visible('.pichat-composer')
    await act(async () => {
      nativeSetValue(textarea, '你好')
      textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()

    expect(posts, JSON.stringify({ posts, esOpened, esFrames, title: visible('.pichat-bar-title')?.textContent })).toHaveLength(2)
    expect(posts[0]?.body).toMatchObject({ home: HOME.path, cwd: '/tmp/proj' })
    expect(posts[0]?.body).not.toHaveProperty('sessionId')
    expect(posts[1]?.path).toBe('/api/sessions/sess-new/turn')
    // 页面没换：还是同一个输入框 DOM 节点，标题已经从「新对话」变成会话。
    expect(visible('.pichat-composer')).toBe(composer)
    expect(visible('.pichat-bar-title')?.textContent).not.toBe('新对话')
    // 刚建的对话还没落盘、集合流也还没推它：侧栏没有这一行，自然没有高亮。
    expect(container.querySelector('.session-item.is-active')).toBeNull()

    // 回到空对话页再点已有会话：进的是轨迹页，点「续接」才进对话页；
    // 之后发消息走续接，只传 sessionId、不传 home。
    const newChat = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('新对话'))!
    await act(async () => newChat.click())
    await settle()
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '新对话')
    // 点「+ 新对话」只回空对话页：侧栏高亮清掉。组在前面点组头时已展开，用户点过的组不再按默认规则收起。
    await waitFor(() => container.querySelector('.session-item') !== null)
    const item = container.querySelector('.session-item') as HTMLElement
    await act(async () => item.click())
    await settle()
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '修一个 bug')
    await waitFor(() => visible('button.pichat-button:not([disabled])') !== null)
    expect(visible('.pichat-composer')).toBeNull()
    posts = []
    await act(async () => visible('button.pichat-button')?.click())
    await settle()
    const again = visible('.pichat-textarea') as HTMLTextAreaElement
    await act(async () => {
      nativeSetValue(again, '继续')
      again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()
    expect(posts[0]?.path).toBe(`/api/sessions/${SESSION.id}/runtime`)
    expect(posts[0]?.body).toEqual({})
    expect(posts[1]?.path).toBe(`/api/sessions/${SESSION.id}/turn`)
  })

  test('被占用的会话：进入不装配只读展示，发首条消息才装配并在分叉上续接', async () => {
    // 集合流推一帧：会话被同机别的进程占用。
    diskSessions = [
      {
        ...SESSION,
        runtimes: [{ origin: 'process', status: 'running', host: 'other', pid: 999, updatedAt: NOW }],
        capabilities: { ...SESSION.capabilities, occupied: true },
      },
    ]
    runtimeReply = 'forked'
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    // 右键「续接」进对话页（与真实入口一致）。
    const item = await expandAndPick()
    await act(async () =>
      item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 })),
    )
    await settle()
    const resumeItem = [...container.querySelectorAll('.sb-menu-item')].find((b) =>
      b.textContent?.includes('继续会话'),
    ) as HTMLElement
    await act(async () => resumeItem.click())
    await settle(80)
    await settle()

    // 进入时不装配：没有 runtime 请求，也没有 turn；提示条在，输入框可用。
    expect(posts, JSON.stringify({ posts, esOpened })).toHaveLength(0)
    expect(visible('.pichat-banner')?.textContent).toContain('分叉上续接')
    expect(visible('.pichat-composer')).not.toBeNull()

    // 发首条消息：先装配（分叉），再对新会话发消息。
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

  test('续接：原目录没了报红条带原路径，重选目录再发就带上 cwd；被别的进程开着时分叉并提示', async () => {
    runtimeReply = 'cwd_missing'
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    const item = await expandAndPick()
    await act(async () => item.click())
    await settle()
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '修一个 bug')
    await waitFor(() => visible('button.pichat-button:not([disabled])') !== null)
    await act(async () => visible('button.pichat-button')?.click())
    await waitFor(() => visible('.pichat-textarea') !== null)
    posts = []
    let again = visible('.pichat-textarea') as HTMLTextAreaElement
    await act(async () => {
      nativeSetValue(again, '继续')
      again.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
    await settle(80)
    await settle()
    // 第一次不带 cwd；红条说清原目录并指路。
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/runtime'])
    expect(visible('.pichat-banner.is-error')?.textContent).toContain('/tmp/proj')
    expect(visible('.pichat-banner.is-error')?.textContent).toContain('左侧点一个目录')

    // 用户在侧栏点一个目录后重发：请求带上新目录，这次服务端装配成功。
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
    expect(visible('.pichat-banner')?.textContent).toContain('分叉')
    // 分叉接上的是新会话：消息发给新会话，页面也跟着换过去。
    expect(posts[1]?.path).toBe('/api/sessions/sess-new/turn')
  })

  test('进对话页就装配、会话流接上；释放运行时后回到这条会话的轨迹页', async () => {
    await act(async () => root.render(<Harness />))
    await settle()
    await settle()
    const item = await expandAndPick()
    await act(async () => item.click())
    await settle()
    await waitFor(() => visible('.pichat-bar-title')?.textContent === '修一个 bug')
    await waitFor(() => visible('button.pichat-button:not([disabled])') !== null)
    posts = []
    esOpened = []
    // 点「继续会话」进对话页：不发消息就装配，事件流因轨迹页已加载完而带 omitTranscript=1 跳过全量回放。
    await act(async () => visible('button.pichat-button')?.click())
    await waitFor(() => visible('.pichat-composer') !== null)
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/runtime'])
    expect(esOpened.some((url) => url.includes('/api/sessions/sess-1/events?omitTranscript=1'))).toBe(true)
    expect(visible('.pichat-bar .pichat-state')?.textContent).toBe('空闲')
    expect(visible('.pichat-bar-actions')?.textContent).not.toContain('继续会话')
    expect(visible('.pichat-bar-actions')?.textContent).toContain('轨迹')
    expect(visible('.viewer-toolbar')).toBeNull()

    // 会话流推一帧含跨步骤连续 toolCall 的 transcript 以及正在输出的 delta：
    // ChatPage 应将连续调用的 tool call 汇聚到同一个默认折叠的 .pichat-tool-group 区域中，
    // 支持按需展开汇聚区和单次 tool call 查看详情。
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

    // 两次跨步骤的连续 tool call 汇聚在同一个 .pichat-tool-group 内，且默认折叠。
    const groups = container.querySelectorAll('.pi-workspace-page:not([hidden]) .pichat-tool-group')
    expect(groups).toHaveLength(1)
    const groupHeadButton = visible('.pichat-tool-group-head') as HTMLButtonElement
    expect(groupHeadButton?.getAttribute('aria-expanded')).toBe('false')
    expect(groupHeadButton?.textContent).toContain('工具调用 · 2 次')
    expect(visible('.pichat-tool-group-list')).toBeNull()

    // 点击汇聚区展开工具列表，每条工具调用同样默认折叠，按需点击才展开单次详情。
    await act(async () => groupHeadButton.click())
    await settle()
    expect(visible('.pichat-tool-group-list')).not.toBeNull()
    const toolItems = container.querySelectorAll<HTMLButtonElement>(
      '.pi-workspace-page:not([hidden]) .pichat-tool-item-head',
    )
    expect(toolItems).toHaveLength(2)
    expect(toolItems[0]?.getAttribute('aria-expanded')).toBe('false')
    expect(visible('.pichat-tool-detail-panel')).toBeNull()

    await act(async () => toolItems[0]!.click())
    await settle()
    expect(toolItems[0]?.getAttribute('aria-expanded')).toBe('true')
    expect(visible('.pichat-tool-detail-panel')?.textContent).toContain('content-a')

    // 服务端装配后推一帧 upserted，侧栏行就有了本进程运行时：右键「释放运行时」可用。
    const collectionStream = EventSourceStub.collection()!
    // 流先给快照再给增量：这里直接给带本进程运行时的快照。
    await act(async () =>
      collectionStream.onmessage?.({
        data: JSON.stringify({
          type: 'snapshot',
          epoch: 'e',
          revision: Date.now(),
          reason: 'connected',
          heartbeatDetected: false,
          pendingDetails: 0,
          truncated: false,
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
    expect(evict?.hasAttribute('disabled'), evict?.outerHTML).toBe(false)
    posts = []
    await act(async () => evict?.click())
    await settle()
    expect(posts.map((p) => p.path)).toEqual(['/api/sessions/sess-1/evict'])
    await waitFor(() => visible('.pichat-composer') === null)
    expect(visible('.pichat-bar-title')?.textContent).toBe('修一个 bug')
    expect(visible('.pichat-bar-actions button.pichat-button')?.textContent).toBe('继续会话')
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
})
