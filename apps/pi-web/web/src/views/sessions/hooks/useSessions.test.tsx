// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Listing, SessionsApi } from '../api'
import { useSessions } from './useSessions'

/**
 * 列表同步：流优先，轮询兜底。
 *
 * 轮询那组用例用一个永远连不上的 EventSource：后台刷新带版本号，服务端说没变就沿用
 * 上一份列表；流在用时轮询停掉，流断了才退回 15 秒一轮的轮询。
 */

/** 与 useSessions 一致：首帧超时 8 秒，超时后退回轮询，周期 15 秒。 */
const FIRST_FRAME_MS = 8_000
const POLL_MS = 15_000

/**
 * 走到第一次兜底拉取。要分两步推：act 只在自己结束时 flush render，
 * 首帧超时的 setPolling(true) 要先 flush 出去，轮询的 setInterval 才挂得上。
 */
async function reachFirstFallbackPoll() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(FIRST_FRAME_MS)
  })
  await act(async () => {
    await vi.advanceTimersByTimeAsync(POLL_MS)
  })
}

/*
 * 流那组用例由测试手动推帧：快照到达后换源、流断了退回轮询、重连后换回。
 */

/** 可控的 EventSource：测试决定何时 open、推帧、报错。 */
class EventSourceStub {
  static sources: EventSourceStub[] = []
  onmessage: ((event: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  onopen: (() => void) | null = null
  closed = false
  constructor(public url: string) {
    EventSourceStub.sources.push(this)
  }
  close() {
    this.closed = true
  }
  emit(frame: unknown) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

const listing = (revision: number): Listing => ({
  root: '/sessions',
  sessions: [],
  revision,
  heartbeatDetected: false,
})

let api: SessionsApi
let calls: Array<{ since: number | undefined }>
/** 按 since 决定回什么：undefined 是整份拉，否则由 respond 给出；抛出即模拟失败。 */
let respond: (since: number | undefined) => Listing | null

beforeEach(() => {
  calls = []
  respond = () => null
  EventSourceStub.sources = []
  ;(globalThis as { EventSource?: unknown }).EventSource = EventSourceStub
  api = {
    baseUrl: '',
    fetchTrajectoryIndex: () => Promise.reject(new Error('unused')),
    fetchTrajectoryRange: () => Promise.reject(new Error('unused')),
    collectionStreamUrl: (root) => `/api/sessions/events?root=${encodeURIComponent(root)}`,
    fetchSessions: (_root, since) => {
      calls.push({ since })
      try {
        return Promise.resolve(since === undefined ? listing(7) : respond(since))
      } catch (failure) {
        return Promise.reject(failure)
      }
    },
    fetchDetail: () => Promise.reject(new Error('不用')),
    sessionTextUrl: () => '',
    fetchPrefs: () => Promise.reject(new Error('不用')),
    updatePrefs: () => Promise.reject(new Error('不用')),
    deleteSession: () => Promise.reject(new Error('不用')),
    fetchSessionText: () => Promise.reject(new Error('不用')),
  }
})

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  vi.useFakeTimers()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.useRealTimers()
})

function Probe({ api }: { api: SessionsApi }) {
  const state = useSessions('/sessions', api)
  return (
    <span data-testid="state">
      {state.listing ? `${state.listing.revision}:${state.listing.source}` : 'none'}|{String(state.loading)}|
      {state.error ?? '-'}|{state.listing?.sessions.length ?? 0}
    </span>
  )
}

const text = () => container.querySelector('[data-testid="state"]')?.textContent

describe('useSessions', () => {
  test('首次整份拉取且不带版本号，随后的轮询带上版本号', async () => {
    await act(async () => root.render(<Probe api={api} />))
    expect(calls).toEqual([{ since: undefined }])
    expect(text()).toBe('7:poll|false|-|0')

    respond = () => null
    await reachFirstFallbackPoll()
    expect(calls[1]).toEqual({ since: 7 })
    // 没变就沿用上一份
    expect(text()).toBe('7:poll|false|-|0')
  })

  test('版本号变了就换成新列表', async () => {
    await act(async () => root.render(<Probe api={api} />))
    respond = () => listing(8)
    await reachFirstFallbackPoll()
    expect(text()).toBe('8:poll|false|-|0')
  })

  test('后台刷新失败不清空列表也不置 loading', async () => {
    await act(async () => root.render(<Probe api={api} />))
    expect(text()).toBe('7:poll|false|-|0')
    // 首次拉成功后服务端挂掉：下一轮刷新失败，界面保留上一份列表。
    respond = () => {
      throw new Error('网络抖动')
    }
    await reachFirstFallbackPoll()
    expect(calls).toHaveLength(2)
    expect(calls[1]).toEqual({ since: 7 })
    expect(text()).toBe('7:poll|false|-|0')
  })

  test('首次拉取失败才清空列表并报错', async () => {
    await act(async () =>
      root.render(
        <Probe api={{ ...api, fetchSessions: () => Promise.reject(new Error('目录不可读')) }} />,
      ),
    )
    expect(text()).toBe('none|false|目录不可读|0')
  })
})

describe('useSessions 的集合流', () => {
  const row = (id: string) => ({
    id,
    kind: 'cli',
    path: `/s/${id}.jsonl`,
    projectDir: 'p',
    projectKey: '/demo/p',
    projectName: 'p',
    cwd: '/demo/p',
    parentFile: null,
    firstMessage: '你好',
    created: 1,
    modified: 1,
    size: 1,
    format: 'pi' as const,
    runtimes: [],
    model: null,
    state: 'discovered' as const,
    capabilities: { canLoad: true, canTurn: false, canEvict: false, canDelete: true, canContinue: true, occupied: false },
    activity: null,
  })
  /** 服务端的帧带的是实体，不是行：这里按实体给，让 toRow 真正跑一遍。 */
  const entityFrame = (revision: number, ids: string[]) => ({
    type: 'snapshot',
    epoch: 'e1',
    revision,
    reason: 'connected',
    heartbeatDetected: true,
    sessions: ids.map((id) => ({ id, state: 'discovered', kind: 'cli', filePath: `/s/${id}.jsonl`, cwd: '/demo/p', title: null, parentFile: null, persistence: 'file', error: null, capabilities: row(id).capabilities, model: null, seenAt: 1, origin: { kind: 'home', homeId: 'h', homePath: '/pi' }, disk: null, runtimes: [] })),
  })
  const upserted = (revision: number, ids: string[]) => ({
    type: 'upserted',
    revision,
    sessions: ids.map((id) => ({ ...entityFrame(revision, [id]).sessions[0], id })),
  })

  test('快照到达后数据源换成流，轮询停掉；之后按帧合并', async () => {
    await act(async () => root.render(<Probe api={api} />))
    expect(text()).toBe('7:poll|false|-|0')
    const source = EventSourceStub.sources[0]
    expect(source.url).toContain('/api/sessions/events')

    await act(async () => source.emit(entityFrame(20, ['a', 'b'])))
    expect(text()).toBe('20:stream|false|-|2')

    // 快照之后轮询不再触发：流在用时靠帧
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(calls).toHaveLength(1)

    await act(async () => source.emit(upserted(21, ['c'])))
    expect(text()).toBe('21:stream|false|-|3')
    await act(async () => source.emit({ type: 'removed', revision: 22, ids: ['a', '不存在'] }))
    expect(text()).toBe('22:stream|false|-|2')
    // 乱序帧丢掉
    await act(async () => source.emit({ type: 'removed', revision: 21, ids: ['b'] }))
    expect(text()).toBe('22:stream|false|-|2')
  })

  test('流断了退回轮询，重连拿到快照再换回', async () => {
    await act(async () => root.render(<Probe api={api} />))
    const source = EventSourceStub.sources[0]
    await act(async () => source.emit(entityFrame(20, ['a'])))
    expect(text()).toBe('20:stream|false|-|1')

    respond = () => null
    await act(async () => source.onerror?.())
    // 轮询重新开张，带的是流给的版本号；列表仍沿用流给的那份
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000)
    })
    expect(calls.at(-1)).toEqual({ since: 20 })
    expect(text()).toBe('20:stream|false|-|1')

    // 重连：EventSource 自己会重连，拿到新快照整份替换，轮询再停
    await act(async () => source.emit(entityFrame(30, ['x', 'y', 'z'])))
    expect(text()).toBe('30:stream|false|-|3')
    const afterReconnect = calls.length
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000)
    })
    expect(calls).toHaveLength(afterReconnect)
  })

  test('快照之前的帧全部丢掉：流总是先给快照', async () => {
    await act(async () => root.render(<Probe api={api} />))
    const source = EventSourceStub.sources[0]
    await act(async () => source.emit(upserted(99, ['z'])))
    expect(text()).toBe('7:poll|false|-|0')
  })

  test('连上但一直没帧：退回轮询，不让侧栏像卡住一样', async () => {
    await act(async () => root.render(<Probe api={api} />))
    await act(async () => EventSourceStub.sources[0].onopen?.())
    expect(text()).toBe('7:poll|false|-|0')
    await reachFirstFallbackPoll()
    expect(calls.length).toBeGreaterThanOrEqual(2)
  })
})
