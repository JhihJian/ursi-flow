import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createServer } from '../src/server.ts'
import type { ApiError } from '../src/types.ts'

/**
 * 设备注册表路由的端到端验证：起真实 HTTP 服务，设备库用内存库（不传 devicesDb）。
 * 真实 ssh 调用（devices-test 的连接自检、ssh-config/hosts 的主机发现）不在这里测，
 * 只测不依赖网络的部分。
 */

interface TestContext {
  baseUrl: string
}

interface DeviceJson {
  name: string
  command: string
  createdAt: string
  updatedAt: string
}

async function withServer(fn: (ctx: TestContext) => Promise<void>): Promise<void> {
  const server = await createServer([])
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('no address')
  const baseUrl = `http://127.0.0.1:${address.port}/api/fs-web`
  try {
    await fn({ baseUrl })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

function wrap(fn: (ctx: TestContext) => Promise<void>): () => Promise<void> {
  return () => withServer(fn)
}

async function post(
  ctx: TestContext,
  route: string,
  body: unknown,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${ctx.baseUrl}/${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: await res.json() }
}

async function get(ctx: TestContext, route: string): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`${ctx.baseUrl}/${route}`)
  return { status: res.status, json: await res.json() }
}

function expectError(json: unknown, code: string): ApiError {
  assert.equal((json as ApiError).code, code, `期望错误 ${code}，实际 ${JSON.stringify(json)}`)
  return json as ApiError
}

test('device 列表初始为空', wrap(async (ctx) => {
  const { status, json } = await get(ctx, 'devices')
  assert.equal(status, 200)
  assert.deepEqual(json, { devices: [] })
}))

test('新增设备后出现在列表里', wrap(async (ctx) => {
  const created = await post(ctx, 'devices', { name: 'nm105', command: 'ssh -p 10000 root@172.16.126.105' })
  assert.equal(created.status, 201)
  assert.deepEqual(created.json, { name: 'nm105' })

  const list = await get(ctx, 'devices')
  assert.equal(list.status, 200)
  const devices = (list.json as { devices: DeviceJson[] }).devices
  assert.equal(devices.length, 1)
  assert.deepEqual(Object.keys(devices[0]!).sort(), ['command', 'createdAt', 'name', 'updatedAt'])
  assert.equal(devices[0]!.name, 'nm105')
  assert.equal(devices[0]!.command, 'ssh -p 10000 root@172.16.126.105')
  assert.match(devices[0]!.createdAt, /^\d{4}-\d{2}-\d{2}T/)
  assert.equal(devices[0]!.createdAt, devices[0]!.updatedAt)
}))

test('重名新增返回 409 exists', wrap(async (ctx) => {
  assert.equal((await post(ctx, 'devices', { name: 'nm105', command: 'ssh nm105' })).status, 201)
  const dup = await post(ctx, 'devices', { name: 'nm105', command: 'ssh other' })
  assert.equal(dup.status, 409)
  expectError(dup.json, 'exists')
}))

test('非法设备名返回 400 bad_request', wrap(async (ctx) => {
  const bad = await post(ctx, 'devices', { name: 'user@host', command: 'ssh user@host' })
  assert.equal(bad.status, 400)
  const error = expectError(bad.json, 'bad_request')
  assert.match(error.message, /\[A-Za-z0-9\]\[A-Za-z0-9\._-\]\*/)
}))

test('含引号或反斜杠的命令被拒绝', wrap(async (ctx) => {
  const quoted = await post(ctx, 'devices', { name: 'q', command: 'ssh host "ls -l"' })
  assert.equal(quoted.status, 400)
  assert.match(expectError(quoted.json, 'bad_request').message, /引号或反斜杠/)

  const single = await post(ctx, 'devices', { name: 'q2', command: `ssh host 'ls'` })
  assert.equal(single.status, 400)

  const slash = await post(ctx, 'devices', { name: 'q3', command: 'ssh host \\ls' })
  assert.equal(slash.status, 400)

  // 首词不是 ssh 同样拒绝，且这条命令不会去连网。
  const notSsh = await post(ctx, 'devices-test', { command: 'ls -l' })
  assert.equal(notSsh.status, 400)
  expectError(notSsh.json, 'bad_request')
}))

test('ssh-args 返回切分后的参数：去掉首词 ssh 与 -t', wrap(async (ctx) => {
  await post(ctx, 'devices', { name: 'nm105', command: 'ssh -p 10000 -t root@nm105' })
  const { status, json } = await get(ctx, 'devices/nm105/ssh-args')
  assert.equal(status, 200)
  assert.deepEqual(json, { name: 'nm105', args: ['-p', '10000', 'root@nm105'] })
}))

test('ssh-args 的非法设备名 400、未知设备 404', wrap(async (ctx) => {
  const bad = await get(ctx, `devices/${encodeURIComponent('a b')}/ssh-args`)
  assert.equal(bad.status, 400)
  expectError(bad.json, 'bad_request')

  const missing = await get(ctx, 'devices/ghost/ssh-args')
  assert.equal(missing.status, 404)
  expectError(missing.json, 'device_not_found')
}))

test('改名后旧名失效，新名可用', wrap(async (ctx) => {
  await post(ctx, 'devices', { name: 'old', command: 'ssh a' })
  const updated = await post(ctx, 'devices-update', { name: 'old', newName: 'new', command: 'ssh b' })
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.json, { success: true })

  assert.deepEqual((await get(ctx, 'devices/new/ssh-args')).json, { name: 'new', args: ['b'] })

  const oldArgs = await get(ctx, 'devices/old/ssh-args')
  assert.equal(oldArgs.status, 404)
  expectError(oldArgs.json, 'device_not_found')

  // 再改旧名：设备已不存在。
  const oldUpdate = await post(ctx, 'devices-update', { name: 'old', command: 'ssh c' })
  assert.equal(oldUpdate.status, 404)
  expectError(oldUpdate.json, 'not_found')
}))

test('改名撞上已有设备返回 409 exists', wrap(async (ctx) => {
  await post(ctx, 'devices', { name: 'a', command: 'ssh a' })
  await post(ctx, 'devices', { name: 'b', command: 'ssh b' })
  const conflict = await post(ctx, 'devices-update', { name: 'a', newName: 'b' })
  assert.equal(conflict.status, 409)
  expectError(conflict.json, 'exists')
}))

test('批量导入逐条独立成败', wrap(async (ctx) => {
  await post(ctx, 'devices', { name: 'dup', command: 'ssh dup' })
  const { status, json } = await post(ctx, 'devices-import', {
    devices: [
      { name: 'ok1', command: 'ssh ok1' },
      { name: 'dup', command: 'ssh dup' },
      { name: 'bad name', command: 'ssh x' },
      { name: 'quoted', command: 'ssh "x"' },
    ],
  })
  assert.equal(status, 200)
  const body = json as { imported: { name: string }[]; failed: { name: string; reason: string }[] }
  assert.deepEqual(body.imported, [{ name: 'ok1' }])
  assert.deepEqual(body.failed.map((item) => item.name), ['dup', 'bad name', 'quoted'])
  assert.match(body.failed[0]!.reason, /已存在/)
}))

test('删除设备后 404，重复删除仍是 404', wrap(async (ctx) => {
  await post(ctx, 'devices', { name: 'gone', command: 'ssh gone' })
  const removed = await post(ctx, 'devices-remove', { name: 'gone' })
  assert.equal(removed.status, 200)
  assert.deepEqual(removed.json, { success: true })
  assert.deepEqual((await get(ctx, 'devices')).json, { devices: [] })

  const again = await post(ctx, 'devices-remove', { name: 'gone' })
  assert.equal(again.status, 404)
  expectError(again.json, 'not_found')
}))

test('没有 ~/.ssh/config 时 ssh-config/hosts 报错', async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'fs-web-home-'))
  const saved = process.env.HOME
  process.env.HOME = home
  try {
    await withServer(async (ctx) => {
      const { status, json } = await get(ctx, 'ssh-config/hosts')
      assert.equal(status, 500)
      const error = json as ApiError
      assert.match(error.message, /\.ssh\/config 不存在$/)
      assert.ok(error.message.startsWith(home), `错误消息应带配置路径：${error.message}`)
    })
  } finally {
    if (saved === undefined) delete process.env.HOME
    else process.env.HOME = saved
    await fs.rm(home, { recursive: true, force: true })
  }
})
