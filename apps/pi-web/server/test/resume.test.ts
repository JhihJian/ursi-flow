import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { upsertDisk, syncProcessRuntimes, type DiskRow } from '../src/sessions/registry.ts'
import { planResume } from '../src/runtime/routes.ts'
import { HomeError } from '../src/shared/pi-home.ts'

/**
 * 续接计划是纯判定：按会话此刻的占用情况决定续写还是分叉。
 * 装配要 SDK，这里不起；三条分支在进程内就能验。
 */

const disk = (id: string, cwd: string, file: string): DiskRow => ({
  id,
  path: file,
  parentFile: null,
  projectDir: 'proj',
  projectKey: cwd,
  projectName: 'proj',
  cwd,
  firstMessage: '你好',
  created: 1,
  modified: 1,
  size: 100,
  format: 'pi',
})

test('没有别的进程：续写同一文件；cwd 以会话头为准，调用方可覆盖', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'pi-resume-cwd-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })
  const file = join(home, 'sessions', 'proj', 'resume-plain.jsonl')
  mkdirSync(join(home, 'sessions', 'proj'), { recursive: true })
  writeFileSync(file, '')
  const entity = upsertDisk({ kind: 'home', homeId: 'h', homePath: home }, disk('resume-plain', cwd, file))
  assert.deepEqual(planResume(entity), { kind: 'resume', file, cwd })
  assert.deepEqual(planResume(entity, tmpdir()), { kind: 'resume', file, cwd: tmpdir() })
})

test('原 cwd 已不存在：409 cwd_missing 带原路径，带上新 cwd 就能续', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'sessions', 'proj', 'resume-cwd-gone.jsonl')
  mkdirSync(join(home, 'sessions', 'proj'), { recursive: true })
  writeFileSync(file, '')
  const gone = join(home, 'deleted-cwd')
  const entity = upsertDisk({ kind: 'home', homeId: 'h', homePath: home }, disk('resume-cwd-gone', gone, file))
  assert.throws(
    () => planResume(entity),
    (error: unknown) =>
      error instanceof HomeError &&
      error.code === 'cwd_missing' &&
      error.status === 409 &&
      error.details.cwd === gone,
  )
  assert.deepEqual(planResume(entity, tmpdir()), { kind: 'resume', file, cwd: tmpdir() })
})

test('别的进程开着：分叉成新会话，落在源文件所在目录，cwd 同原会话', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'pi-resume-cwd-'))
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })
  const file = join(home, 'sessions', 'proj', 'resume-busy.jsonl')
  mkdirSync(join(home, 'sessions', 'proj'), { recursive: true })
  writeFileSync(file, '')
  const id = 'resume-busy'
  const entity = upsertDisk({ kind: 'home', homeId: 'h', homePath: home }, disk(id, cwd, file))
  const otherPid = process.pid + 1
  syncProcessRuntimes([
    {
      sessionId: id,
      fact: {
        instanceId: `process:${hostname()}:${otherPid}:${id}`,
        origin: 'process',
        host: hostname(),
        pid: otherPid,
        status: 'running',
        updatedAt: Date.now(),
      },
      hint: { sessionFile: file, cwd },
    },
  ])
  assert.deepEqual(planResume(entity), { kind: "fork", file, cwd, sourceId: id })
  // 本进程自己的心跳不算占用：不该因为自己刚释放运行时的心跳残留而分叉。
  syncProcessRuntimes([
    {
      sessionId: id,
      fact: {
        instanceId: `process:${hostname()}:${process.pid}:${id}`,
        origin: 'process',
        host: hostname(),
        pid: process.pid,
        status: 'running',
        updatedAt: Date.now(),
      },
      hint: { sessionFile: file, cwd },
    },
  ])
  assert.equal(planResume(entity).kind, 'resume')
  // 跨机心跳不算占用：那边写的是它自己机器上的副本
  syncProcessRuntimes([
    {
      sessionId: id,
      fact: {
        instanceId: `process:other-host:1:${id}`,
        origin: 'process',
        host: 'other-host',
        pid: 1,
        status: 'running',
        updatedAt: Date.now(),
      },
      hint: { sessionFile: file, cwd },
    },
  ])
  assert.equal(planResume(entity).kind, 'resume')
})

test('文件已被外部删除：404 session_not_found', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const file = join(home, 'sessions', 'proj', 'resume-gone.jsonl')
  const entity = upsertDisk({ kind: 'home', homeId: 'h', homePath: home }, disk('resume-gone', tmpdir(), file))
  assert.throws(
    () => planResume(entity),
    (error: unknown) => error instanceof HomeError && error.code === 'session_not_found' && error.status === 404,
  )
})
