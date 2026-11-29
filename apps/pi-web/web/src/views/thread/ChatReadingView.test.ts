// @vitest-environment jsdom
import { describe, expect, test } from 'vitest'
import { parsePiJsonl } from 'pi-agent-trajectory-viewer'
import { projectChatReadingTurns } from './ChatReadingView'

function parseLines(rows: unknown[]) {
  return parsePiJsonl(rows.map((row) => JSON.stringify(row)).join('\n') + '\n')
}

describe('projectChatReadingTurns', () => {
  test('会话未运行时，停在 toolUse / 未回传 toolResult 的轮次不再标为 running', () => {
    const parsed = parseLines([
      { type: 'session', version: 3, id: 's1', cwd: '/p' },
      {
        type: 'message',
        id: 'u1',
        parentId: 's1',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'run' }] },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'sleep 10' } }],
        },
      },
    ])

    expect(projectChatReadingTurns(parsed.turns, false)[0]?.status).toBe('aborted')
    expect(projectChatReadingTurns(parsed.turns, true)[0]?.status).toBe('running')
  })

  test('已有后续轮次时，历史轮次即使停在 toolUse 也不标为 running', () => {
    const parsed = parseLines([
      { type: 'session', version: 3, id: 's2', cwd: '/p' },
      {
        type: 'message',
        id: 'u1',
        parentId: 's2',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'turn1' }] },
      },
      {
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: '2026-01-01T00:00:01.000Z',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'sleep 10' } }],
        },
      },
      {
        type: 'message',
        id: 'u2',
        parentId: 'a1',
        timestamp: '2026-01-01T00:00:02.000Z',
        message: { role: 'user', content: [{ type: 'text', text: 'turn2' }] },
      },
      {
        type: 'message',
        id: 'a2',
        parentId: 'u2',
        timestamp: '2026-01-01T00:00:03.000Z',
        message: {
          role: 'assistant',
          stopReason: 'toolUse',
          content: [{ type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'ls' } }],
        },
      },
    ])

    const runningTurns = projectChatReadingTurns(parsed.turns, true)
    expect(runningTurns[0]?.status).toBe('aborted')
    expect(runningTurns[1]?.status).toBe('running')

    const stoppedTurns = projectChatReadingTurns(parsed.turns, false)
    expect(stoppedTurns[0]?.status).toBe('aborted')
    expect(stoppedTurns[1]?.status).toBe('aborted')
  })
})
