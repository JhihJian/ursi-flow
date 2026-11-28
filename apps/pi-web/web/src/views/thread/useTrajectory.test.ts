// @vitest-environment jsdom
import { describe, expect, test, vi } from 'vitest'
import { SLICE_BUDGET, tailSlice, trajectoryStats, useTrajectory, type TrajectoryIndex } from './useTrajectory'
import type { SessionsApi } from '../sessions/api'
import { renderHook, waitFor } from '@testing-library/react'

/** 与服务端索引器同口径的最小索引：头 + 2 个 turn，turn 2 里有 toolCall → toolResult。 */
function fixture(): { index: TrajectoryIndex; file: string } {
  const rows = [
    { type: 'session', version: 3, id: 's', cwd: '/p' },
    { type: 'message', id: 'u1', parentId: 's', timestamp: '2026-01-01T00:00:00.000Z', message: { role: 'user', content: [{ type: 'text', text: 'q1' }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-01-01T00:00:01.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'r1' }] } },
    { type: 'message', id: 'u2', parentId: 'a1', timestamp: '2026-01-01T00:00:02.000Z', message: { role: 'user', content: [{ type: 'text', text: 'q2' }] } },
    { type: 'message', id: 'a2', parentId: 'u2', timestamp: '2026-01-01T00:00:03.000Z', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: { path: 'f' } }] } },
    { type: 'message', id: 'r2', parentId: 'a2', timestamp: '2026-01-01T00:00:04.000Z', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'read', content: [{ type: 'text', text: 'x'.repeat(4096) }] } },
    { type: 'message', id: 'a3', parentId: 'r2', timestamp: '2026-01-01T00:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'r3' }] } },
  ]
  const text = rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  const encoder = new TextEncoder()
  let offset = 0
  const lines = rows.map((row, i) => {
    const bytes = encoder.encode(JSON.stringify(row) + '\n')
    const kind = row.type === 'session' ? 'header' : (row as { message?: { role?: string } }).message?.role === 'toolresult' ? 'toolresult' : ((row as { message?: { role?: string } }).message?.role as 'user' | 'assistant') ?? 'other'
    const l = { line: i, start: offset, end: offset + bytes.length - 1, kind: kind as never, onBranch: true, turn: i === 0 ? 0 : i <= 2 ? 1 : 2, at: Date.parse((row as { timestamp?: string }).timestamp ?? '') || null }
    offset += bytes.length
    return l
  })
  const turns = [
    { turn: 1, firstLine: 1, lastLine: 2, start: lines[1].start, end: lines[2].end + 1, id: 'u1', at: lines[1].at },
    { turn: 2, firstLine: 3, lastLine: 6, start: lines[3].start, end: lines[6].end + 1, id: 'u2', at: lines[3].at },
  ]
  return { index: { sessionId: 's', revision: '1.1', len: offset, lines, turns }, file: text }
}

describe('tailSlice', () => {
  test('预算够时整份一片，从 0 开始', () => {
    const { index } = fixture()
    const s = tailSlice(index, index.len, SLICE_BUDGET)!
    expect(s.start).toBe(0)
    expect(s.end).toBe(index.len)
    expect(s.lines.map((l) => l.line)).toEqual([0, 1, 2, 3, 4, 5, 6])
  })

  test('预算小：优先在 turn 边界停，尾片只含 turn 2', () => {
    const { index } = fixture()
    const turn2Bytes = index.turns[1].end - index.turns[1].start
    const s = tailSlice(index, index.len, turn2Bytes)!
    expect(s.start).toBe(index.turns[1].start)
    expect(s.lines.map((l) => l.line)).toEqual([3, 4, 5, 6])
    // 再往前翻：turn 1 + 头
    const s2 = tailSlice(index, s.start, turn2Bytes)!
    expect(s2.start).toBe(0)
    expect(s2.lines.map((l) => l.line)).toEqual([0, 1, 2])
    expect(tailSlice(index, s2.start, turn2Bytes)).toBeNull()
  })

  test('单个 turn 超预算：在 turn 内按行切，不劈行', () => {
    const { index } = fixture()
    // 预算比 4096 字节的 toolResult 行小：尾片 = a3 一行（最后一行无论大小都收），r2 自己一片
    const small = 100
    const s1 = tailSlice(index, index.len, small)!
    expect(s1.lines.map((l) => l.line)).toEqual([6])
    const s2 = tailSlice(index, s1.start, small)!
    expect(s2.lines.map((l) => l.line)).toEqual([5])
    expect(s2.end - s2.start).toBeGreaterThan(4096)
    const s3 = tailSlice(index, s2.start, small)!
    expect(s3.lines.map((l) => l.line)).toEqual([4])
    const s4 = tailSlice(index, s3.start, small)!
    expect(s4.lines.map((l) => l.line)).toEqual([3])
    const s5 = tailSlice(index, s4.start, small)!
    expect(s5.lines.map((l) => l.line)).toEqual([2])
    const s6 = tailSlice(index, s5.start, small)!
    expect(s6.lines.map((l) => l.line)).toEqual([1])
    const s7 = tailSlice(index, s6.start, small)!
    expect(s7.lines.map((l) => l.line)).toEqual([0])
    expect(s7.start).toBe(0)
    expect(tailSlice(index, s7.start, small)).toBeNull()
  })

  test('片拼起来是整个文件', () => {
    const { index } = fixture()
    let before = index.len
    const covered: Array<[number, number]> = []
    while (before > 0) {
      const s = tailSlice(index, before, 50)!
      covered.push([s.start, s.end])
      before = s.start
    }
    expect(covered.at(-1)![0]).toBe(0)
    for (let i = 1; i < covered.length; i++) expect(covered[i][1]).toBe(covered[i - 1][0])
  })
})

describe('useTrajectory', () => {
  function apiWith(file: string, index: TrajectoryIndex, budget = 50): SessionsApi & { ranges: Array<[number, number]> } {
    const bytes = new TextEncoder().encode(file)
    const ranges: Array<[number, number]> = []
    const origBudget = SLICE_BUDGET
    const api = {
      baseUrl: '',
      fetchSessions: () => Promise.reject(new Error('unused')),
      collectionStreamUrl: () => '',
      fetchDetail: () => Promise.reject(new Error('unused')),
      sessionTextUrl: () => '',
      fetchTrajectoryIndex: () => Promise.resolve(index),
      fetchTrajectoryRange: (_r: string, _id: string, start: number, end: number) => {
        ranges.push([start, end])
        return Promise.resolve(bytes.subarray(start, end))
      },
      fetchPrefs: () => Promise.reject(new Error('unused')),
      updatePrefs: () => Promise.reject(new Error('unused')),
      deleteSession: () => Promise.reject(new Error('unused')),
      fetchSessionText: () => Promise.reject(new Error('unused')),
      ranges,
    } as unknown as SessionsApi & { ranges: Array<[number, number]> }
    void origBudget
    void budget
    return api
  }

  test('尾端优先：先请求尾片，done 后 turns 与全量 parse 一致，tool 配对完整', async () => {
    const { index, file } = fixture()
    const api = apiWith(file, index)
    const { result } = renderHook(() => useTrajectory(api, '/sessions', 's', true, 50))
    await waitFor(() => expect(result.current.state.status).toBe('done'), { timeout: 3000 })
    expect(api.ranges.length).toBeGreaterThan(1)
    expect(api.ranges[0][1]).toBe(index.len)
    expect(api.ranges.at(-1)![0]).toBe(0)
    const turns = (result.current.state as { turns: Array<{ turn: number; groups: Array<{ title: string; cells: Array<{ kind: string; callId?: string; result?: string }> }> }> }).turns
    expect(turns.map((t) => t.turn)).toEqual([1, 2])
    const cells = turns.flatMap((t) => t.groups.flatMap((g) => g.cells))
    const tool = cells.find((c) => c.kind === 'tool')!
    expect(tool.callId).toBe('c1')
    expect(tool.result?.length).toBe(4096)
    expect(cells.filter((c) => c.kind === 'tool').length).toBe(1)
    expect(trajectoryStats(turns as never)).toEqual({ turns: 2, tools: 1, messages: 6 })
  })

  test('disabled 时不请求', async () => {
    const { index, file } = fixture()
    const api = apiWith(file, index)
    const { result } = renderHook(() => useTrajectory(api, '/sessions', 's', false))
    await new Promise((r) => setTimeout(r, 20))
    expect(result.current.state.status).toBe('idle')
    expect(api.ranges).toEqual([])
  })

  test('索引失败进入 error', async () => {
    const { index, file } = fixture()
    const api = apiWith(file, index)
    api.fetchTrajectoryIndex = () => Promise.reject(new Error('不是 pi 会话文件'))
    const { result } = renderHook(() => useTrajectory(api, '/sessions', 's', true))
    await waitFor(() => expect(result.current.state.status).toBe('error'))
    expect((result.current.state as { message: string }).message).toBe('不是 pi 会话文件')
  })
})

void vi
