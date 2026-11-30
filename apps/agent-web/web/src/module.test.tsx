// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { WorkspaceProvider } from '@ursi/workspace-shell'
import {
  createAgentModule,
  formatIoTps,
  formatTokenCount,
  phaseBadgeLabel,
  toPiSessionCard,
} from './module'
import { sortSessionCards } from './types'

const NOW = Date.now()

const SAMPLE_OUTPUT_SESSION = {
  id: 'sess-output-1',
  kind: 'chat',
  cwd: '/data/dev/ursi-flow',
  title: '设计活跃会话卡片模块',
  firstMessage: '现在设计新模块，希望能展示agent会话的卡片列表',
  latestMessage: '我希望新模块是 apps/agent-web 集成到shell-web中',
  originated: 'web' as const,
  state: 'running',
  model: { provider: 'anthropic', modelId: 'claude-sonnet-4', thinkingLevel: 'high' },
  runtimes: [{ origin: 'local' as const, status: 'running' as const, host: 'devbox', pid: 1001, updatedAt: NOW }],
  telemetry: {
    startedAt: NOW - 180_000,
    completedTurns: 4,
    tokens: {
      input: 12400,
      output: 3200,
      cacheRead: 8000,
      cacheWrite: 1000,
      total: 24600,
      contextTokens: 12400,
    },
    phase: {
      category: 'output' as const,
      substate: 'talking' as const,
      since: NOW - 5_000,
      metrics: {
        inputTokens: 12400,
        outputTps: 48.2,
        streamingOutputTokens: 240,
      },
    },
    tmuxPane: null,
  },
}

const SAMPLE_WAIT_SESSION = {
  id: 'sess-wait-2',
  kind: 'cli',
  cwd: '/srv/backend',
  title: null,
  firstMessage: '排查数据库连接池泄漏',
  latestMessage: '跑一下压力测试脚本',
  originated: null,
  state: 'discovered',
  model: { provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'medium' },
  runtimes: [{ origin: 'process' as const, status: 'running' as const, host: 'devbox', pid: 2048, updatedAt: NOW - 1000 }],
  telemetry: {
    startedAt: NOW - 600_000,
    completedTurns: 7,
    tokens: {
      input: 45000,
      output: 8900,
      cacheRead: 0,
      cacheWrite: 0,
      total: 53900,
      contextTokens: 45000,
    },
    phase: {
      category: 'wait' as const,
      substate: 'wait_tool' as const,
      since: NOW - 15_000,
      toolName: 'bash',
      toolDetail: 'npm run test:stress',
    },
    tmuxPane: '%3',
  },
}

class EventSourceStub {
  static all: EventSourceStub[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(public url: string) {
    EventSourceStub.all.push(this)
  }
  close() {}
}

let container: HTMLDivElement
let root: Root

beforeEach(() => {
  EventSourceStub.all = []
  ;(globalThis as { EventSource?: unknown }).EventSource = EventSourceStub
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/agy')) {
      return new Response(
        JSON.stringify({
          epoch: 'e-agy',
          revision: 1,
          heartbeatDetected: true,
          sessions: [],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({
        epoch: 'e1',
        revision: 1,
        heartbeatDetected: true,
        sessions: [SAMPLE_WAIT_SESSION, SAMPLE_OUTPUT_SESSION],
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )
  }) as typeof fetch

  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function settle(ms = 10): Promise<void> {
  await act(async () => {
    await Promise.resolve()
    await new Promise((done) => setTimeout(done, ms))
  })
}

describe('Agent 会话卡片纯函数与契约映射', () => {
  test('formatIoTps 按 In: 12.4k tok | Out: 48.2 t/s 格式输出', () => {
    expect(formatTokenCount(12400)).toBe('12.4k')
    expect(
      formatIoTps({
        inputTokens: 12400,
        outputTps: 48.2,
        streamingOutputTokens: 120,
      }),
    ).toBe('In: 12.4k tok | Out: 48.2 t/s')
  })

  test('phaseBadgeLabel 覆盖 output(thinking/talking/tool_calling) 与 wait(wait_tool/wait_user/wait_llm)', () => {
    expect(
      phaseBadgeLabel({
        category: 'output',
        substate: 'thinking',
        since: NOW,
        metrics: { inputTokens: 1000, outputTps: 30, streamingOutputTokens: 50 },
      }),
    ).toMatchObject({ categoryLabel: 'OUTPUT', substateLabel: 'thinking' })

    expect(
      phaseBadgeLabel({
        category: 'output',
        substate: 'tool_calling',
        since: NOW,
        toolName: 'edit_file',
        metrics: { inputTokens: 1000, outputTps: 25, streamingOutputTokens: 40 },
      }),
    ).toMatchObject({
      categoryLabel: 'OUTPUT',
      substateLabel: 'tool calling',
      detailText: '生成调用 edit_file',
    })

    expect(
      phaseBadgeLabel({
        category: 'wait',
        substate: 'wait_tool',
        since: NOW,
        toolName: 'bash',
        toolDetail: 'cargo test',
      }),
    ).toMatchObject({
      categoryLabel: 'WAIT',
      substateLabel: 'wait tool',
      detailText: 'bash: cargo test',
    })

    expect(
      phaseBadgeLabel({
        category: 'wait',
        substate: 'wait_user',
        since: NOW,
        interactionKind: 'confirm',
      }),
    ).toMatchObject({
      categoryLabel: 'WAIT',
      substateLabel: 'wait user',
      detailText: '等待用户确认权限',
    })

    expect(
      phaseBadgeLabel({
        category: 'wait',
        substate: 'wait_llm',
        since: NOW,
      }),
    ).toMatchObject({
      categoryLabel: 'WAIT',
      substateLabel: 'wait llm',
    })
  })

  test('toPiSessionCard 正确提取项目位置契约 URI、标题与意图摘要', () => {
    const card = toPiSessionCard(SAMPLE_OUTPUT_SESSION)
    expect(card.agentType).toBe('pi')
    expect(card.carrier).toBe('web')
    expect(card.locationUri).toBe('file:///data/dev/ursi-flow')
    expect(card.projectName).toBe('ursi-flow')
    expect(card.title).toBe('设计活跃会话卡片模块')
    expect(card.description).toBe('我希望新模块是 apps/agent-web 集成到shell-web中')
    expect(card.completedTurns).toBe(4)
    expect(card.tokens.total).toBe(24600)
  })

  test('sortSessionCards 严格按 startedAt 启动时间降序排序，不随 output/wait 状态跳动', () => {
    const olderOutput = toPiSessionCard({
      ...SAMPLE_OUTPUT_SESSION,
      id: 'older-output',
      telemetry: { ...SAMPLE_OUTPUT_SESSION.telemetry, startedAt: 1000 },
    })
    const newerWait = toPiSessionCard({
      ...SAMPLE_WAIT_SESSION,
      id: 'newer-wait',
      telemetry: { ...SAMPLE_WAIT_SESSION.telemetry, startedAt: 2000 },
    })
    const sorted = sortSessionCards([olderOutput, newerWait])
    expect(sorted.map((c) => c.sessionId)).toEqual(['newer-wait', 'older-output'])
  })
})

describe('agent-web 模块渲染与跨模块动作', () => {
  test('侧边栏展开态主体留空，折叠态显示活跃与输出计数；工作区平铺渲染活跃卡片与 I/O TPS', async () => {
    const openedSessions: Array<{ sessionId: string; cwd?: string }> = []
    const openedDirs: Array<{ uri: string }> = []

    const mod = createAgentModule({
      piApiBaseUrl: '/api/pi',
      host: {
        openPiSession: (target) => openedSessions.push(target),
        openInFiles: async (target) => {
          openedDirs.push(target)
        },
      },
    })
    const Provider = mod.Provider!

    await act(async () => {
      root.render(
        <WorkspaceProvider>
          <Provider>
            <mod.Sidebar collapsed={false} collapse={() => undefined} expand={() => undefined} />
            <mod.Workspace />
          </Provider>
        </WorkspaceProvider>,
      )
    })
    await settle(30)

    // 侧边栏留空
    expect(container.querySelector('.agent-sidebar-empty')).not.toBeNull()

    // 工作区渲染两张卡片，且 output 状态排在 wait 状态前面
    const cards = [...container.querySelectorAll<HTMLElement>('.agent-card')]
    expect(cards).toHaveLength(2)
    expect(cards[0]?.getAttribute('data-card-id')).toBe('pi:sess-output-1')
    expect(cards[1]?.getAttribute('data-card-id')).toBe('pi:sess-wait-2')

    // output 卡片显示 In: 12.4k tok | Out: 48.2 t/s
    const tpsEl = cards[0]?.querySelector('[data-testid="card-io-tps"]')
    expect(tpsEl?.textContent).toBe('In: 12.4k tok | Out: 48.2 t/s')

    // wait 卡片显示 wait tool 与工具摘要
    expect(cards[1]?.textContent).toContain('wait tool')
    expect(cards[1]?.textContent).toContain('bash: npm run test:stress')
    expect(cards[1]?.textContent).toContain('7 轮')
    expect(cards[1]?.textContent).toContain('53.9k')

    // 点击「打开会话 →」触发跨模块命令
    const openBtn = cards[0]?.querySelector<HTMLButtonElement>('.agent-card-action')
    expect(openBtn).not.toBeNull()
    await act(async () => openBtn!.click())
    expect(openedSessions).toEqual([{ sessionId: 'sess-output-1', cwd: '/data/dev/ursi-flow' }])

    // 点击项目目录触发 fs-web 定位
    const dirBtn = cards[0]?.querySelector<HTMLButtonElement>('.agent-project-link')
    expect(dirBtn).not.toBeNull()
    await act(async () => dirBtn!.click())
    expect(openedDirs[0]?.uri).toBe('file:///data/dev/ursi-flow')
  })
})
