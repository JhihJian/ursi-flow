import { describe, expect, it } from 'vitest'
import {
  AGY_SESSION_KIND,
  createAgyModule,
  filterSidebarSessions,
  formatContextDetail,
  formatPhaseSummary,
  formatTokenCount,
  groupSidebarSessions,
  resolveSessionDevice,
} from './module'
import {
  formatUsageDetail,
  formatUsageSummary,
  formatUsageWindow,
  type AgySession,
  type AgyUsage,
} from './types'
import { resolveAgyCwdFromUri } from './store'

describe('agy-web module contract', () => {
  it('createAgyModule 导出符合工作区外壳契约的 id、context.kind 与 commands (openSession + prompt)', () => {
    const mod = createAgyModule({ apiBaseUrl: '/api/agy' })
    expect(mod.id).toBe('agy')
    expect(mod.title).toBe('Agy')
    expect(mod.context.kind).toBe(AGY_SESSION_KIND)
    expect(mod.keepMounted).toBe(true)
    expect(typeof mod.commands.openSession).toBe('function')
    expect(typeof mod.commands.prompt).toBe('function')
  })

  it('formatPhaseSummary 与 formatTokenCount 正确格式化遥测指标', () => {
    expect(formatTokenCount(0)).toBe('0')
    expect(formatTokenCount(14250)).toBe('14.3k')
    expect(
      formatPhaseSummary({
        category: 'output',
        substate: 'talking',
        since: 1000,
        metrics: { inputTokens: 12000, outputTps: 45.6, streamingOutputTokens: 200 },
      }),
    ).toBe('OUTPUT · talking · 45.6 t/s')

    expect(
      formatPhaseSummary({
        category: 'wait',
        substate: 'wait_tool',
        since: 1000,
        toolName: 'run_command',
      }),
    ).toBe('WAIT · run_command')
  })
})

describe('agy-web usage formatting', () => {
  const okUsage: AgyUsage = {
    status: 'ok',
    buckets: [
      { group: 'Gemini Models', window: 'weekly', usedPercent: 9, resetsAt: Date.parse('2026-12-07T10:50:49Z') },
      { group: 'Gemini Models', window: '5h', usedPercent: 34, resetsAt: Date.parse('2026-11-30T15:50:49Z') },
      { group: 'Claude and GPT models', window: 'weekly', usedPercent: 0, resetsAt: null },
    ],
    weekly: { group: 'Gemini Models', window: 'weekly', usedPercent: 9, resetsAt: Date.parse('2026-12-07T10:50:49Z') },
    session: { group: 'Gemini Models', window: '5h', usedPercent: 34, resetsAt: Date.parse('2026-11-30T15:50:49Z') },
    updatedAt: 0,
    error: null,
    kind: null,
    retryAtMs: null,
  }

  it('formatUsageSummary 顶栏默认展示 5h 剩余百分比且不带 5h 字眼，无 5h 时回退 weekly', () => {
    expect(formatUsageSummary(okUsage)).toBe('66%')
    expect(formatUsageSummary({ ...okUsage, session: null })).toBe('91%')
    expect(formatUsageSummary({ ...okUsage, session: null, weekly: null })).toBe('–')
  })

  it('formatUsageWindow 用短标签展示剩余百分比', () => {
    expect(formatUsageWindow(okUsage.weekly)).toBe('W 91%')
    expect(formatUsageWindow(okUsage.session)).toBe('5h 66%')
    expect(formatUsageWindow(null)).toBe('–')
  })

  it('formatUsageDetail 按分组列出明细，未使用的桶标注未使用，非 ok 时给出原因', () => {
    const detail = formatUsageDetail(okUsage)
    expect(detail.split('\n')).toHaveLength(3)
    expect(detail).toContain('Gemini Models · W 剩余 91%')
    expect(detail).toContain('Gemini Models · 5h 剩余 66%')
    expect(detail).toContain('Claude and GPT models · W 剩余 100% · 未使用')
    expect(formatUsageDetail({ ...okUsage, status: 'unavailable', error: '未登录' })).toBe('未登录')
  })

  it('resolveAgyCwdFromUri 把 file:// 变绝对路径、ssh:// 原样保留、空值返回空串', () => {
    expect(resolveAgyCwdFromUri('file:///data/dev/ursi-flow')).toBe('/data/dev/ursi-flow')
    expect(resolveAgyCwdFromUri('ssh://nm105/srv/app')).toBe('ssh://nm105/srv/app')
    expect(resolveAgyCwdFromUri(null)).toBe('')
  })
})

function makeSession(overrides: Partial<AgySession> = {}): AgySession {
  return {
    id: 'sess-1',
    agentType: 'agy',
    kind: 'chat',
    originated: 'web',
    cwd: '/data/dev/ursi-flow',
    locationUri: 'file:///data/dev/ursi-flow',
    projectName: 'ursi-flow',
    title: 'Test Session',
    firstMessage: 'hello',
    latestMessage: 'hello',
    parentConversationId: null,
    state: 'ready',
    model: null,
    telemetry: {
      startedAt: 1000,
      completedTurns: 1,
      tmuxPane: null,
      tokens: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30, contextTokens: null },
      phase: { category: 'wait', substate: 'wait_user', since: 1000, interactionKind: 'idle' },
    },
    disk: null,
    runtimes: [],
    capabilities: { occupied: false, hasTmux: false, tmuxSession: '', canAttachTui: true },
    ...overrides,
  }
}

describe('agy-web sidebar device & external filtering', () => {
  it('resolveSessionDevice 区分本机与远程设备', () => {
    expect(resolveSessionDevice(makeSession())).toBe('本机')
    expect(
      resolveSessionDevice(
        makeSession({
          cwd: 'ssh://nm105/srv/app',
          locationUri: 'ssh://nm105/srv/app',
        }),
      ),
    ).toBe('nm105')
  })

  it('filterSidebarSessions 默认隐藏外部会话，开启后显示，并支持按设备名搜索', () => {
    const webLocal = makeSession({ id: 'web-local', originated: 'web' })
    const webRemote = makeSession({
      id: 'web-remote',
      originated: 'web',
      cwd: 'ssh://nm105/srv/app',
      locationUri: 'ssh://nm105/srv/app',
      projectName: 'app',
    })
    const extLocal = makeSession({ id: 'ext-local', originated: null, title: 'External' })
    const all = [webLocal, webRemote, extLocal]

    expect(filterSidebarSessions(all, '', false).map((s) => s.id)).toEqual([
      'web-local',
      'web-remote',
    ])
    expect(filterSidebarSessions(all, '', true).map((s) => s.id)).toEqual([
      'web-local',
      'web-remote',
      'ext-local',
    ])
    expect(filterSidebarSessions(all, 'nm105', false).map((s) => s.id)).toEqual(['web-remote'])
    expect(filterSidebarSessions(all, 'External', false)).toEqual([])
    expect(filterSidebarSessions(all, 'External', true).map((s) => s.id)).toEqual(['ext-local'])
  })

  it('groupSidebarSessions 按设备与目录分开分组并携带 device 标识', () => {
    const localRepo = makeSession({
      id: 's1',
      cwd: '/data/dev/ursi-flow',
      locationUri: 'file:///data/dev/ursi-flow',
      projectName: 'ursi-flow',
    })
    const remoteRepo = makeSession({
      id: 's2',
      cwd: 'ssh://nm105/data/dev/ursi-flow',
      locationUri: 'ssh://nm105/data/dev/ursi-flow',
      projectName: 'ursi-flow',
    })
    const groups = groupSidebarSessions([localRepo, remoteRepo])
    expect(groups).toHaveLength(2)
    expect(groups[0]).toMatchObject({ projectName: 'ursi-flow', device: '本机' })
    expect(groups[1]).toMatchObject({ projectName: 'ursi-flow', device: 'nm105' })
  })

  it('formatContextDetail 格式化当前上下文水位与累计 Token 明细', () => {
    expect(
      formatContextDetail({
        input: 1200,
        output: 340,
        cacheRead: 45000,
        cacheWrite: 0,
        total: 46540,
        contextTokens: 42300,
      }),
    ).toBe('当前上下文：42.3k tok\n累计：输入 1.2k · 缓存 45k · 输出 340')

    expect(
      formatContextDetail({
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
        contextTokens: null,
      }),
    ).toContain('当前上下文：未知')
  })
})
