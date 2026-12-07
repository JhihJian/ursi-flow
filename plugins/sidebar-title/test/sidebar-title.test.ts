import assert from 'node:assert/strict'
import test from 'node:test'
import { handleHookPayload } from '../agy/hook.mjs'
import { registerSidebarTitleExtension } from '../pi/extension.ts'

test('agy/hook.mjs 在各生命周期钩子写入 @status 与 @title，PreToolUse 始终放行', () => {
  const calls: Array<{ target: string; key: string; value: string }> = []
  const setTmuxOption = (target: string, key: string, value: string) => {
    calls.push({ target, key, value })
  }

  assert.deepEqual(
    handleHookPayload({ hookEventName: 'SessionStart' }, { tmuxTarget: '%1', setTmuxOption }),
    {},
  )
  assert.deepEqual(
    handleHookPayload(
      {
        hookEventName: 'PreToolUse',
        lastUserInput: '<USER_REQUEST>\n实现 sidebar-title 插件\n</USER_REQUEST>',
      },
      { tmuxTarget: '%1', setTmuxOption },
    ),
    { decision: 'allow' },
  )
  assert.deepEqual(
    handleHookPayload({ hookEventName: 'Stop' }, { tmuxTarget: '%1', setTmuxOption }),
    {},
  )

  assert.deepEqual(calls, [
    { target: '%1', key: '@status', value: 'idle' },
    { target: '%1', key: '@status', value: 'running' },
    { target: '%1', key: '@title', value: '实现 sidebar-title 插件' },
    { target: '%1', key: '@status', value: 'idle' },
  ])
})

test('pi/extension.ts 在各生命周期事件写入 @status 与 @title', () => {
  const handlers = new Map<string, (payload: Record<string, unknown>) => void>()
  const calls: Array<{ target: string; key: string; value: string }> = []

  registerSidebarTitleExtension(
    {
      on(event, handler) {
        handlers.set(event, handler)
      },
    },
    {
      tmuxTarget: '%2',
      setTmuxOption(target, key, value) {
        calls.push({ target, key, value })
      },
    },
  )

  handlers.get('session_start')?.({})
  handlers.get('input')?.({ text: '  修复   构建错误  ' })
  handlers.get('agent_start')?.({})
  handlers.get('agent_end')?.({})

  assert.deepEqual(calls, [
    { target: '%2', key: '@status', value: 'idle' },
    { target: '%2', key: '@title', value: '修复 构建错误' },
    { target: '%2', key: '@status', value: 'running' },
    { target: '%2', key: '@status', value: 'idle' },
  ])
})
