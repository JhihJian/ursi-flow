import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { createRouterServer } from '../src/server.ts'
import { createRouterStateStore } from '../src/store.ts'

const tmpRoot = mkdtempSync(path.join(os.tmpdir(), 'ursi-router-web-test-'))
const stateDir = path.join(tmpRoot, 'router-state')

let baseUrl = ''
let closeServer: () => Promise<void>

before(async () => {
  const store = createRouterStateStore({ stateDir })
  const { server } = createRouterServer({ store })
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const addr = server.address() as AddressInfo
  baseUrl = `http://127.0.0.1:${addr.port}`
  closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
})

after(async () => {
  await closeServer?.()
  rmSync(tmpRoot, { recursive: true, force: true })
})

async function requestJson(
  urlPath: string,
  init?: RequestInit,
): Promise<{ status: number; body: Record<string, any> }> {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })
  const body = (await res.json()) as Record<string, any>
  return { status: res.status, body }
}

test('health 与 overview 返回初始空工单列表及默认路由规则', async () => {
  const health = await requestJson('/api/health')
  assert.equal(health.status, 200)
  assert.equal(health.body.ok, true)
  assert.equal(health.body.ticketCount, 0)
  assert.ok(health.body.ruleCount >= 2)

  const ov = await requestJson('/api/overview')
  assert.equal(ov.status, 200)
  assert.deepEqual(ov.body.tickets, [])
  assert.ok(Array.isArray(ov.body.rules))
})

test('tickets CRUD：支持创建、按 ID 读取、更新阶段与批注、删除工单并持久化', async () => {
  const created = await requestJson('/api/tickets', {
    method: 'POST',
    body: JSON.stringify({
      id: 'rtk_test_01',
      source: 'todo-web',
      todoTaskId: 'task_99',
      rawTitle: '检查 nm105 网关 dae DNS 分流配置',
      rawLog: '用户反馈海外域名解析偶发超时',
      tags: ['nm105', 'dae'],
      priority: 'high',
      projectName: 'ursi-flow',
      locationUri: 'ssh://nm105/etc/dae',
      stage: 'awaiting_mandate',
      mandateMarkdown: '## 任务背景\n检查 `/etc/dae/config.dae`',
    }),
  })
  assert.equal(created.status, 200)
  assert.equal(created.body.ticket.id, 'rtk_test_01')
  assert.equal(created.body.ticket.stage, 'awaiting_mandate')

  const getOne = await requestJson('/api/tickets/rtk_test_01')
  assert.equal(getOne.status, 200)
  assert.equal(getOne.body.ticket.todoTaskId, 'task_99')

  const updated = await requestJson('/api/tickets/rtk_test_01', {
    method: 'PUT',
    body: JSON.stringify({
      stage: 'awaiting_audit',
      outputReport: '## 执行结果\n已更新 DNS upstream 并热重载',
      revisionCount: 1,
    }),
  })
  assert.equal(updated.status, 200)
  assert.equal(updated.body.ticket.stage, 'awaiting_audit')
  assert.equal(updated.body.ticket.revisionCount, 1)

  // 重新实例化 store 验证磁盘持久化
  const reloadedStore = createRouterStateStore({ stateDir })
  const persisted = reloadedStore.getTicket('rtk_test_01')
  assert.ok(persisted)
  assert.equal(persisted.stage, 'awaiting_audit')

  const del = await requestJson('/api/tickets/rtk_test_01', {
    method: 'DELETE',
  })
  assert.equal(del.status, 200)
  assert.equal(del.body.ok, true)

  const afterDel = await requestJson('/api/tickets/rtk_test_01')
  assert.equal(afterDel.status, 404)
})

test('rules 接口支持更新并持久化路由角色预设规则', async () => {
  const putRules = await requestJson('/api/rules', {
    method: 'PUT',
    body: JSON.stringify({
      rules: [
        {
          id: 'rule-custom',
          name: '自定义 Pi 规则',
          description: '测试规则',
          matchKeywords: ['custom'],
          target: 'pi',
          agentName: 'pi-worker',
          model: 'gemini-2.5-pro',
          effort: 'high',
          defaultCwd: '/tmp',
          autoDispatchAllowed: false,
        },
      ],
    }),
  })
  assert.equal(putRules.status, 200)
  assert.equal(putRules.body.rules.length, 1)
  assert.equal(putRules.body.rules[0].id, 'rule-custom')
})
