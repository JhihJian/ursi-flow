import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const stateRoot = mkdtempSync(join(tmpdir(), 'pi-origin-state-'))
process.env.PI_WEB_STATE = stateRoot

const { homes } = await import('../src/config/registry.ts')
const {
  collectionCursor,
  capabilitiesOf,
  detachRuntime,
  externalOrigin,
  getEntity,
  homeOrigin,
  listEntities,
  originOfRoot,
  syncProcessRuntimes,
  syncRuntime,
  transition,
} = await import('../src/sessions/registry.ts')
import type { RuntimeSnapshot } from '../src/sessions/registry.ts'
const { ConflictError } = await import('../src/shared/rw.ts')

function tick(ms = 5): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

test('root 正好是某个已登记 home 的 sessions/ 时归属按 home 算，其它一律 external', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-origin-home-'))
  writeFileSync(join(dir, 'settings.json'), '{}')
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  const home = await homes.add({ mode: 'adopt', path: dir, name: '归属测试' })
  try {
    const sessionsRoot = join(dir, 'sessions')
    assert.deepEqual(originOfRoot(sessionsRoot), homeOrigin(dir))
    assert.deepEqual(originOfRoot(sessionsRoot).kind, 'home')
    assert.deepEqual(originOfRoot(dir), externalOrigin(dir))
    assert.deepEqual(originOfRoot(join(dir, 'elsewhere')), externalOrigin(join(dir, 'elsewhere')))

    const entity = syncRuntime({
      sessionId: 'origin-root-matches-home',
      kind: 'chat',
      homePath: dir,
      filePath: join(sessionsRoot, 'origin-root-matches-home.jsonl'),
      cwd: '/demo/alpha',
      toState: 'ready',
      instanceId: 'inst-origin',
    })
    const origin = originOfRoot(sessionsRoot)
    assert.ok(listEntities({ origin }).some((item) => item.id === entity.id))
    detachRuntime(entity.id, 'inst-origin')
  } finally {
    await homes.remove(home.id)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('心跳合流：按 home 归属，携带名称、路径、模型与时间戳', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-origin-home-'))
  writeFileSync(join(dir, 'settings.json'), '{}')
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  const home = await homes.add({ mode: 'adopt', path: dir, name: '心跳归属' })
  try {
    const id = 'beat-with-home'
    const file = join(dir, 'sessions', 'proj', `${id}.jsonl`)
    const fact = { instanceId: `process:h:1:${id}`, origin: 'process' as const, host: 'h', pid: 1, status: 'idle' as const, updatedAt: 1000 }

    syncProcessRuntimes([
      { sessionId: id, fact, hint: { homePath: dir, sessionFile: file, cwd: '/demo/proj', name: 'CLI 会话', model: 'prov/model-x', updatedAt: 1000 } },
    ])
    const entity = listEntities({ origin: homeOrigin(dir) }).find((item) => item.id === id)
    assert.ok(entity)
    assert.equal(entity.state, 'discovered')
    assert.equal(entity.title, 'CLI 会话')
    assert.equal(entity.filePath, file)
    assert.equal(entity.seenAt, 1000)
    assert.deepEqual(entity.model, { provider: 'prov', modelId: 'model-x', thinkingLevel: '' })

    // 心跳消失：无本地运行时的实体被摘掉
    syncProcessRuntimes([])
    assert.equal(getEntity(id), null)
  } finally {
    await homes.remove(home.id)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('心跳没给路径与 home 的会话：归 external 空根，不混进任何 home 的清单', () => {
  const fact = { instanceId: 'process:h:1:nopath', origin: 'process' as const, host: 'h', pid: 1, status: 'idle' as const, updatedAt: 1 }
  syncProcessRuntimes([{ sessionId: 'beat-no-path', fact }])
  const entity = listEntities({ query: 'beat-no-path' })[0]
  assert.ok(entity)
  assert.equal(entity.filePath, null)
  assert.equal(entity.origin.kind, 'external')
  assert.equal(listEntities({ origin: homeOrigin('/pi') }).some((item) => item.id === 'beat-no-path'), false)
  assert.equal(listEntities({ state: 'live' }).some((item) => item.id === 'beat-no-path'), false)
  syncProcessRuntimes([])
})

test('心跳不刷 seenAt，实质变化（状态、标题）才刷', () => {
  const snap = (over: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot => ({
    sessionId: 'seenat-only-on-change',
    kind: 'chat',
    homePath: '/pi',
    filePath: '/pi/sessions/seenat-only-on-change.jsonl',
    cwd: '/demo/alpha',
    toState: 'ready',
    instanceId: 'inst-1',
    ...over,
  })
  const entity = syncRuntime(snap())
  const born = entity.seenAt

  tick()
  assert.ok(Date.now() > born)
  const settled = collectionCursor().revision
  syncRuntime(snap())
  assert.equal(entity.seenAt, born)
  assert.equal(collectionCursor().revision, settled)

  syncRuntime(snap({ toState: 'running' }))
  const ran = entity.seenAt
  assert.ok(ran >= born)
  assert.ok(collectionCursor().revision > settled)

  syncRuntime(snap({ toState: 'running', title: '首条消息' }))
  assert.ok(entity.seenAt >= ran)
  assert.equal(entity.title, '首条消息')
  detachRuntime(entity.id, 'inst-1')
})

test('状态迁移只走 transition：非法跳转抛 ConflictError', () => {
  syncProcessRuntimes([
    {
      sessionId: 'transition-illegal',
      fact: { instanceId: 'process:h:1:ti', origin: 'process', host: 'h', pid: 1, status: 'idle', updatedAt: 1 },
      hint: { homePath: '/pi', sessionFile: '/pi/sessions/ti.jsonl', cwd: '/demo/alpha' },
    },
  ])
  const entity = getEntity('transition-illegal')!
  assert.equal(entity.state, 'discovered')
  assert.throws(() => transition(entity.id, 'running'), ConflictError)
  assert.throws(() => transition(entity.id, 'ready'), ConflictError)
  assert.equal(entity.state, 'discovered')

  assert.equal(transition('transition-never-registered', 'loading'), null)
  assert.equal(listEntities({ query: 'transition-never-registered' }).length, 0)

  transition(entity.id, 'loading')
  const since = entity.stateSince
  const revision = collectionCursor().revision
  transition(entity.id, 'loading')
  assert.equal(entity.stateSince, since)
  assert.equal(collectionCursor().revision, revision)
  syncProcessRuntimes([])
})

test('loading→ready→running→ready 链路：stateSince 递增，版本号跟着走', () => {
  syncProcessRuntimes([
    {
      sessionId: 'transition-chain',
      fact: { instanceId: 'process:h:1:tc', origin: 'process', host: 'h', pid: 1, status: 'idle', updatedAt: 1 },
      hint: { homePath: '/pi', sessionFile: '/pi/sessions/tc.jsonl', cwd: '/demo/alpha' },
    },
  ])
  const entity = getEntity('transition-chain')!
  let last = entity.stateSince
  const run = (to: 'loading' | 'ready' | 'running' | 'failed') => {
    tick()
    const before = collectionCursor().revision
    transition(entity.id, to)
    assert.equal(entity.state, to)
    assert.ok(entity.stateSince > last, `${to} 的 stateSince 要递增`)
    assert.ok(collectionCursor().revision > before, `${to} 要递增集合版本`)
    last = entity.stateSince
  }

  run('loading')
  run('ready')
  run('running')
  run('ready')
  run('running')
  run('failed')
  run('running')
  syncProcessRuntimes([])
})

test('syncRuntime 按目标状态迁移，装配失败可以带错误落成 failed', () => {
  const base = {
    kind: 'chat' as const,
    homePath: '/pi',
    filePath: '/pi/sessions/assemble-failed.jsonl',
    cwd: '/demo/alpha',
    instanceId: 'inst-assemble',
  }
  syncProcessRuntimes([
    {
      sessionId: 'assemble-failed',
      fact: { instanceId: 'process:h:1:af', origin: 'process', host: 'h', pid: 1, status: 'idle', updatedAt: 1 },
      hint: { homePath: '/pi', sessionFile: base.filePath, cwd: base.cwd },
    },
  ])
  const entity = getEntity('assemble-failed')!
  assert.equal(transition('assemble-failed', 'loading')?.state, 'loading')
  const failed = transition('assemble-failed', 'failed', {
    error: { message: '模型不存在', phase: 'assemble' },
  })
  assert.equal(failed?.state, 'failed')
  assert.equal(failed?.error?.phase, 'assemble')
  assert.equal(transition('assemble-failed', 'loading')?.state, 'loading')
  const ready = syncRuntime({ ...base, sessionId: 'assemble-failed', toState: 'ready' })
  assert.equal(ready.state, 'ready')
  assert.equal(ready.error, null)
  assert.equal(getEntity('assemble-failed')?.state, 'ready')
  assert.equal(entity.id, 'assemble-failed')
  detachRuntime('assemble-failed', 'inst-assemble')
  syncProcessRuntimes([])
})

test('同机异进程心跳：仍可续接，但 occupied 为真，续接接口据此分叉', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-origin-home-'))
  writeFileSync(join(dir, 'settings.json'), '{}')
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  const home = await homes.add({ mode: 'adopt', path: dir, name: '异进程心跳' })
  try {
    const id = 'beat-other-process'
    const file = join(dir, 'sessions', 'proj', `${id}.jsonl`)
    const otherPid = process.pid + 1
    syncProcessRuntimes([
      {
        sessionId: id,
        fact: {
          instanceId: `process:${hostname()}:${otherPid}:${id}`,
          origin: 'process' as const,
          host: hostname(),
          pid: otherPid,
          status: 'running' as const,
          updatedAt: Date.now(),
        },
        hint: { homePath: dir, sessionFile: file, cwd: '/demo/proj' },
      },
    ])
    const entity = getEntity(id)!
    const after = capabilitiesOf(entity)
    assert.equal(after.canContinue, true)
    assert.equal(after.occupied, true)

    syncProcessRuntimes([
      {
        sessionId: id,
        fact: {
          instanceId: `process:${hostname()}:${process.pid}:${id}`,
          origin: 'process' as const,
          host: hostname(),
          pid: process.pid,
          status: 'running' as const,
          updatedAt: Date.now(),
        },
        hint: { homePath: dir, sessionFile: file, cwd: '/demo/proj' },
      },
    ])
    assert.equal(capabilitiesOf(entity).occupied, false)

    syncProcessRuntimes([
      {
        sessionId: id,
        fact: {
          instanceId: `process:other-host:1:${id}`,
          origin: 'process' as const,
          host: 'other-host',
          pid: 1,
          status: 'running' as const,
          updatedAt: Date.now(),
        },
        hint: { homePath: dir, sessionFile: file, cwd: '/demo/proj' },
      },
    ])
    assert.equal(capabilitiesOf(entity).occupied, false)
    syncProcessRuntimes([])
  } finally {
    await homes.remove(home.id)
    rmSync(dir, { recursive: true, force: true })
  }
})
