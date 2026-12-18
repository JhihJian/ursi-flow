import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ResourceEngine } from '@ursi/resource-engine'
import type { PtyRelayHooks } from '../src/index.ts'
import { RawWsClient } from './support/raw-ws-client.ts'
import { startRelayServer, stopRelayServer } from './support/relay-server.ts'

type Data = { marker: string }

function fakeEngine(openPty: ResourceEngine['openPty']): ResourceEngine {
  return { openPty } as unknown as ResourceEngine
}

test('fake engine：launch 失败返回 error，下一条连接仍可用', async () => {
  let launchCount = 0
  const hooks: PtyRelayHooks<Data> = {
    launch: async () => {
      launchCount += 1
      throw new Error('launch failed in ordinary test')
    },
  }
  const server = await startRelayServer(fakeEngine(async () => {
    throw new Error('openPty must not be called')
  }), hooks)
  try {
    for (const session of ['first', 'second']) {
      const client = await RawWsClient.connect(server.port, `/terminal/${session}`)
      const error = await client.waitForText('error')
      assert.equal(error.message, 'launch failed in ordinary test')
      await client.waitForClose()
      client.destroy()
    }
    assert.equal(launchCount, 2)
  } finally {
    await stopRelayServer(server.server)
  }
})

test('fake engine：PTY error 通过 error 回调和 error 帧暴露', async () => {
  const errors: string[] = []
  const hooks: PtyRelayHooks<Data> = {
    launch: () => ({
      locationUri: 'file:///tmp',
      command: ['sh', '-lc', 'true'],
      data: { marker: 'error' },
    }),
    onError: (_context, message) => errors.push(message),
  }
  const engine = fakeEngine(async (_cwd, _options, onEvent) => {
    setTimeout(() => onEvent({ kind: 'error', error: 'fake PTY failed' }), 10)
    return { write: () => {}, resize: () => {}, close: () => {} }
  })
  const server = await startRelayServer(engine, hooks)
  try {
    const client = await RawWsClient.connect(server.port, '/terminal/error')
    const error = await client.waitForText('error')
    assert.equal(error.message, 'fake PTY failed')
    await client.waitForClose()
    assert.deepEqual(errors, ['fake PTY failed'])
    client.destroy()
  } finally {
    await stopRelayServer(server.server)
  }
})

test('fake engine：launch、openPty、onOpen、onExit 顺序和参数稳定', async () => {
  const calls: string[] = []
  let opened: { cwd: string; command: string; args: string[]; cols: number; rows: number } | undefined
  const hooks: PtyRelayHooks<Data> = {
    launch: ({ sessionId }) => {
      calls.push(`launch:${sessionId}`)
      return {
        locationUri: 'file:///tmp',
        command: ['sh', '-lc', 'fake-command'],
        meta: { type: 'meta', sessionId, cwd: 'file:///tmp' },
        data: { marker: 'order' },
      }
    },
    onOpen: () => calls.push('onOpen'),
    onExit: (_context, code) => calls.push(`onExit:${code}`),
  }
  const engine = fakeEngine(async (cwd, options, onEvent) => {
    calls.push('openPty')
    opened = { cwd, command: options.command, args: options.args ?? [], cols: options.cols, rows: options.rows }
    setTimeout(() => {
      onEvent({ kind: 'data', data: Buffer.from('fake-output') })
      onEvent({ kind: 'exit', exitCode: 4 })
    }, 10)
    return { write: () => {}, resize: () => {}, close: () => {} }
  })
  const server = await startRelayServer(engine, hooks)
  try {
    const client = await RawWsClient.connect(server.port, '/terminal/order?cols=90&rows=33')
    await client.waitForOutput('fake-output')
    const closed = await client.waitForText('closed')
    assert.equal(typeof closed.message, 'string')
    await client.waitForClose()
    assert.deepEqual(calls, ['launch:order', 'openPty', 'onOpen', 'onExit:4'])
    assert.deepEqual(opened, {
      cwd: 'file:///tmp',
      command: 'sh',
      args: ['-lc', 'fake-command'],
      cols: 90,
      rows: 33,
    })
    client.destroy()
  } finally {
    await stopRelayServer(server.server)
  }
})

test('fake engine：launch 等待期间 close 不调用 openPty', async () => {
  let openCount = 0
  const hooks: PtyRelayHooks<Data> = {
    launch: async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { locationUri: 'file:///tmp', command: ['true'], data: { marker: 'race' } }
    },
  }
  const engine = fakeEngine(async () => {
    openCount += 1
    throw new Error('openPty must not be called after close')
  })
  const server = await startRelayServer(engine, hooks)
  try {
    const client = await RawWsClient.connect(server.port, '/terminal/race')
    client.close()
    await client.waitForClose()
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(openCount, 0)
  } finally {
    await stopRelayServer(server.server)
  }
})

test('心跳超时：客户端无 Pong 响应时自动触发 onDetach 并关闭 PTY 句柄', async () => {
  let closed = false
  let detached = false
  const hooks: PtyRelayHooks<Data> = {
    launch: ({ sessionId }) => ({
      locationUri: 'file:///tmp',
      command: ['cat'],
      meta: { type: 'meta', sessionId },
      data: { marker: 'hb' },
    }),
    onDetach: () => {
      detached = true
    },
  }
  const engine = fakeEngine(async () => ({
    write: () => {},
    resize: () => {},
    close: () => {
      closed = true
    },
  }))
  const server = await startRelayServer(engine, hooks, { intervalMs: 200, timeoutMs: 350 })
  try {
    const client = await RawWsClient.connect(server.port, '/terminal/hb-timeout')
    await client.waitForText('meta')
    // RawWsClient 收到 Ping 不会自动回 Pong，等待超时后服务端应主动销毁连接并触发 onDetach
    await client.waitForClose()
    assert.equal(detached, true)
    assert.equal(closed, true)
  } finally {
    await stopRelayServer(server.server)
  }
})
