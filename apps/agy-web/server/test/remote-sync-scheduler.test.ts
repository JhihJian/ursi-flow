import assert from 'node:assert/strict'
import test from 'node:test'
import { RemoteDeviceSyncScheduler } from '../src/remote-sync-scheduler.ts'

test('RemoteDeviceSyncScheduler 对同设备并发执行单飞互斥，不同设备可并行', async () => {
  const scheduler = new RemoteDeviceSyncScheduler()
  let callsA = 0
  let callsB = 0

  await Promise.all([
    scheduler.run('dev-a', async () => {
      callsA += 1
      await new Promise((r) => setTimeout(r, 30))
    }),
    scheduler.run('dev-a', async () => {
      callsA += 1
    }),
    scheduler.run('dev-b', async () => {
      callsB += 1
      await new Promise((r) => setTimeout(r, 30))
    }),
  ])

  assert.equal(callsA, 1)
  assert.equal(callsB, 1)
  scheduler.dispose()
})

test('RemoteDeviceSyncScheduler 失败时按指数退避，成功后清零统计', async () => {
  let clock = 10_000
  const warnings: string[] = []
  const scheduler = new RemoteDeviceSyncScheduler({
    baseBackoffMs: 1_000,
    maxBackoffMs: 4_000,
    now: () => clock,
    onWarn: (msg) => warnings.push(msg),
  })

  let attempts = 0
  const failFn = async () => {
    attempts += 1
    throw new Error('timeout')
  }

  await scheduler.run('dev-a', failFn)
  assert.equal(attempts, 1)
  assert.equal(scheduler.getStats()[0]?.backoffMs, 1_000)

  // 退避窗口内再次触发会被跳过
  await scheduler.run('dev-a', failFn)
  assert.equal(attempts, 1)

  // 超过第一次退避后再次失败，退避翻倍到 2000ms
  clock += 1_000
  await scheduler.run('dev-a', failFn)
  assert.equal(attempts, 2)
  assert.equal(scheduler.getStats()[0]?.backoffMs, 2_000)
  assert.equal(warnings.length, 2)

  // 退避结束后成功一次，退避清零
  clock += 2_000
  await scheduler.run('dev-a', async () => {
    attempts += 1
  })
  assert.equal(attempts, 3)
  const stat = scheduler.getStats()[0]
  assert.equal(stat?.consecutiveFailures, 0)
  assert.equal(stat?.backoffMs, 0)
  assert.equal(stat?.lastError, null)
  scheduler.dispose()
})

test('RemoteDeviceSyncScheduler.schedule 合并高频防抖事件', async () => {
  const scheduler = new RemoteDeviceSyncScheduler()
  let runs = 0
  const fn = async () => {
    runs += 1
  }

  scheduler.schedule('dev-a', fn, 30)
  scheduler.schedule('dev-a', fn, 30)
  scheduler.schedule('dev-a', fn, 30)

  await new Promise((r) => setTimeout(r, 80))
  assert.equal(runs, 1)
  scheduler.dispose()
})
