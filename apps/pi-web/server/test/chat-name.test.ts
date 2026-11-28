import assert from 'node:assert/strict'
import test from 'node:test'
import { nameIfUnnamed } from '../src/runtime/chat.ts'

/**
 * 没名字的会话用首条用户消息命名，名字经 SDK 写进会话文件，
 * 列表扫描、会话页标题、/name 改名都从同一处读。
 */

function fake(initial: { name: string | null; lastPrompt: string }) {
  const calls: string[] = []
  const session = { setSessionName: (name: string) => calls.push(name) }
  return { chat: { ...initial, session } as unknown as Parameters<typeof nameIfUnnamed>[0], calls }
}

test('没名字且收到过消息：用消息首行命名，折叠空白、截到 60 字', () => {
  const { chat, calls } = fake({ name: null, lastPrompt: '  帮我把\n\t注册表 的归属  改对  ' })
  nameIfUnnamed(chat)
  assert.deepEqual(calls, ['帮我把 注册表 的归属 改对'])

  const { chat: long, calls: longCalls } = fake({ name: null, lastPrompt: 'x'.repeat(100) })
  nameIfUnnamed(long)
  assert.equal(longCalls[0].length, 60)
})

test('已经有名字（用户 /name 过）不再覆盖', () => {
  const { chat, calls } = fake({ name: '我起的名字', lastPrompt: '随便' })
  nameIfUnnamed(chat)
  assert.deepEqual(calls, [])
})

test('还没收到过消息就不命名：空会话没有父节点可挂', () => {
  const { chat, calls } = fake({ name: null, lastPrompt: '' })
  nameIfUnnamed(chat)
  assert.deepEqual(calls, [])
})

// ---------------------------------------------------------------------------
// 进展：正在跑的工具、重试、压缩
// ---------------------------------------------------------------------------

import { activityView, applyActivity, type ChatActivity } from '../src/runtime/chat.ts'

const fresh = (): ChatActivity => ({ tools: new Set(), retry: null, compacting: false })

test('进展：工具可并行，开始记名、结束清名；视图只报第一个', () => {
  const activity = fresh()
  applyActivity(activity, { type: 'tool_execution_start', toolName: 'bash' })
  applyActivity(activity, { type: 'tool_execution_start', toolName: 'read' })
  assert.deepEqual([...activity.tools], ['bash', 'read'])
  applyActivity(activity, { type: 'tool_execution_end', toolName: 'bash' })
  assert.deepEqual([...activity.tools], ['read'])
  assert.deepEqual(activityView(activity), { tool: 'read', compacting: false })
  applyActivity(activity, { type: 'tool_execution_end', toolName: 'read' })
  assert.deepEqual(activityView(activity), { compacting: false })
})

test('进展：重试与压缩各自同一时刻最多一个，结束即清', () => {
  const activity = fresh()
  applyActivity(activity, { type: 'auto_retry_start', attempt: 2, maxAttempts: 4 })
  applyActivity(activity, { type: 'compaction_start' })
  assert.deepEqual(activityView(activity), {
    retry: { attempt: 2, maxAttempts: 4 },
    compacting: true,
  })
  applyActivity(activity, { type: 'auto_retry_end', success: true, attempt: 2 })
  applyActivity(activity, { type: 'compaction_end' })
  assert.deepEqual(activityView(activity), { compacting: false })
})

test('进展：字段缺失或类型不对时不当成工具，不往集合里塞 undefined', () => {
  const activity = fresh()
  applyActivity(activity, { type: 'tool_execution_start' })
  applyActivity(activity, { type: 'tool_execution_start', toolName: 42 })
  assert.equal(activity.tools.size, 0)
  applyActivity(activity, { type: 'auto_retry_start', attempt: 'x', maxAttempts: null })
  assert.deepEqual(activity.retry, { attempt: 0, maxAttempts: 0 })
})
