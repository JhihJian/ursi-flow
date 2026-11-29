import { describe, expect, test } from 'vitest'
import { row } from '../test-fixtures'
import {
  defaultFoldedGroups,
  formatAge,
  formatBytes,
  formatWhen,
  commonDirPrefix,
  groupSessions,
  matchesQuery,
  sessionMeta,
  sessionTitle,
  shortRoot,
  splitPinnedGroups,
} from './format'

describe('sessionTitle', () => {
  test('改名优先，其次首条用户消息，最后退到 id', () => {
    expect(sessionTitle(row({ name: '改过名的会话' }))).toBe('改过名的会话')
    expect(sessionTitle(row({}))).toBe('第一条用户消息')
    expect(sessionTitle(row({ firstMessage: '   ', name: undefined }))).toBe('01a20000-000')
  })

  test('过长的首条消息压成一行并截断', () => {
    const title = sessionTitle(row({ firstMessage: `a\n${'b'.repeat(200)}` }))
    expect(title.length).toBeLessThanOrEqual(81)
    expect(title.includes('\n')).toBe(false)
    expect(title.endsWith('…')).toBe(true)
  })
})

describe('formatBytes', () => {
  test('按 B / KB / MB 分档', () => {
    expect(formatBytes(0)).toBe('—')
    expect(formatBytes(1023)).toBe('1023 B')
    expect(formatBytes(2048)).toBe('2.0 KB')
    expect(formatBytes(128 * 1024)).toBe('128 KB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.0 MB')
    expect(formatBytes(Number.NaN)).toBe('—')
  })
})

describe('formatAge', () => {
  const now = Date.parse('2026-01-10T12:00:00.000Z')
  test('一分钟内算刚刚，之后按分钟、小时、天', () => {
    expect(formatAge(now - 30_000, now)).toBe('刚刚')
    expect(formatAge(now - 5 * 60_000, now)).toBe('5 分钟前')
    expect(formatAge(now - 3 * 3_600_000, now)).toBe('3 小时前')
    expect(formatAge(now - 2 * 86_400_000, now)).toBe('2 天前')
  })

  test('超过一周给日期，跨年带上年份', () => {
    expect(formatAge(Date.parse('2026-01-01T00:00:00.000Z'), now)).toMatch(/^01-0[12]$/)
    expect(formatAge(Date.parse('2025-06-01T00:00:00.000Z'), now)).toBe('2025-06-01')
  })
})

describe('sessionMeta', () => {
  test('有体积时显示体积，体积为 0 时为空', () => {
    expect(sessionMeta(row())).toBe('2.0 KB')
    expect(sessionMeta(row({ size: 0 }))).toBe('')
  })
})

describe('matchesQuery', () => {
  const item = row({ name: '接口超时排查' })
  test('空查询全过，多词必须都命中', () => {
    expect(matchesQuery(item, '   ')).toBe(true)
    expect(matchesQuery(item, '接口 超时')).toBe(true)
    expect(matchesQuery(item, '接口 不存在')).toBe(false)
  })

  test('项目路径与 id 也参与匹配', () => {
    expect(matchesQuery(item, 'alpha')).toBe(true)
    expect(matchesQuery(item, '01a20000')).toBe(true)
  })
})

describe('groupSessions', () => {
  const older = row({ id: 'b', projectKey: '/demo/alpha', projectName: 'alpha', modified: 1000 })
  const newer = row({ id: 'c', projectKey: '/demo/alpha', projectName: 'alpha', modified: 3000 })
  const other = row({ id: 'd', projectKey: '/demo/beta', projectName: 'beta', cwd: '/demo/beta', modified: 2000 })

  test('组按最新活动倒序，组内同样倒序', () => {
    const groups = groupSessions([older, newer, other])
    expect(groups.map((group) => group.name)).toEqual(['alpha', 'beta'])
    expect(groups[0].sessions.map((session) => session.id)).toEqual(['c', 'b'])
    expect(groups[0].newest).toBe(3000)
  })

  test('命不中搜索的会话被丢掉，因此空掉的组不出现', () => {
    const groups = groupSessions([older, newer, other], 'beta')
    expect(groups).toHaveLength(1)
    expect(groups[0].name).toBe('beta')
    expect(groupSessions([older, other], '不存在')).toEqual([])
  })
})

describe('formatWhen', () => {
  test('固定成 YYYY-MM-DD HH:mm，个位补零', () => {
    const stamp = new Date(2026, 0, 5, 9, 7).getTime()
    expect(formatWhen(stamp)).toBe('2026-01-05 09:07')
    expect(formatWhen(Number.NaN)).toBe('—')
  })
})

describe('defaultFoldedGroups', () => {
  const groups = groupSessions([
    row({ id: 'a', path: '/r/a.jsonl', projectKey: '/p1', projectName: 'p1', modified: 300 }),
    row({ id: 'b', path: '/r/b.jsonl', projectKey: '/p2', projectName: 'p2', modified: 200 }),
  ])

  test('活跃会话列表默认全部展开', () => {
    expect([...defaultFoldedGroups(groups, null)]).toEqual([])
    expect([...defaultFoldedGroups(groups, 'a')]).toEqual([])
  })
})

describe('shortRoot', () => {
  test('保留末两段，短路径原样返回', () => {
    expect(shortRoot('/home/me/.pi/agent/sessions')).toBe('…/agent/sessions')
    expect(shortRoot('/data/dev')).toBe('/data/dev')
  })
})

describe('splitPinnedGroups', () => {
  const groups = groupSessions([
    row({ id: 'a', projectKey: '/p1', projectName: 'p1', modified: 300 }),
    row({ id: 'b', projectKey: '/p2', projectName: 'p2', modified: 200 }),
    row({ id: 'c', projectKey: '/p3', projectName: 'p3', modified: 100 }),
  ])

  test('关注段按设定的顺序，其余保持原样', () => {
    const split = splitPinnedGroups(groups, ['/p3', '/p1'])
    expect(split.pinned.map((group) => group.name)).toEqual(['p3', 'p1'])
    expect(split.rest.map((group) => group.name)).toEqual(['p2'])
  })

  test('当前清单里不存在的键、重复的键都不产生空组', () => {
    const split = splitPinnedGroups(groups, ['/nope', '/p2', '/p2'])
    expect(split.pinned.map((group) => group.name)).toEqual(['p2'])
    expect(split.rest.map((group) => group.name)).toEqual(['p1', 'p3'])
  })

  test('没有关注时全部留在其余段', () => {
    const split = splitPinnedGroups(groups, [])
    expect(split.pinned).toEqual([])
    expect(split.rest).toHaveLength(3)
  })
})

describe('commonDirPrefix', () => {
  test('所有路径共有的目录段', () => {
    expect(commonDirPrefix(['/data/dev/a', '/data/dev/b'])).toBe('/data/dev')
  })
  test('只按目录段比，不按字符', () => {
    expect(commonDirPrefix(['/data/dev/a', '/data/dev-2/b'])).toBe('/data')
  })
  test('没有公共段时为空', () => {
    expect(commonDirPrefix(['/a/x', '/b/y'])).toBe('/')
  })
})

describe('groupSessions 的组头标签', () => {
  test('label 是相对公共前缀的路径', () => {
    const rows = [
      row({ id: '1', cwd: '/data/dev/a', projectKey: '/data/dev/a', modified: 3 }),
      row({ id: '2', cwd: '/data/dev/b/sub', projectKey: '/data/dev/b/sub', modified: 2 }),
    ]
    const groups = groupSessions(rows)
    expect(groups.map((g) => g.label)).toEqual(['a', 'b/sub'])
  })
  test('没有公共前缀时保留原名', () => {
    const rows = [
      row({ id: '1', cwd: '/a/x', projectKey: '/a/x', modified: 2 }),
      row({ id: '2', cwd: '/b/y', projectKey: '/b/y', modified: 1 }),
    ]
    expect(groupSessions(rows).map((g) => g.label)).toEqual(['/a/x', '/b/y'])
  })
})
