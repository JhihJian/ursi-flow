import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { getEntity, syncProcessRuntimes } from '../src/sessions/registry.ts'
import { planResume } from '../src/runtime/routes.ts'
import { HomeError } from '../src/shared/pi-home.ts'

/**
 * 续接计划是纯判定：按会话此刻的占用情况决定续写还是分叉。
 * 装配要 SDK，这里不起；三条分支在进程内就能验。
 */

function registerBeat(home: string, id: string, cwd: string, file: string, pid = 1, host = 'other-host') {
  syncProcessRuntimes([
    {
      sessionId: id,
      fact: {
        instanceId: `process:${host}:${pid}:${id}`,
        origin: 'process',
        host,
        pid,
        status: 'running',
        updatedAt: Date.now(),
      },
      hint: { homePath: home, sessionFile: file, cwd },
    },
  ])
  return getEntity(id)!
}

test('没有同机别的进程：续写同一文件；cwd 以会话头为准，调用方可覆盖', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  const cwd = mkdtempSync(join(tmpdir(), 'pi-resume-cwd-'))
  t.after(() => {
    syncProcessRuntimes([])
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })
  const file = join(home, 'sessions', 'proj', 'resume-plain.jsonl')
  mkdirSync(join(home, 'sessions', 'proj'), { recursive: true })
  writeFileSync(file, '')
  const entity = registerBeat(home, 'resume-plain', cwd, file)
  assert.deepEqual(planResume(entity), { kind: 'resume', file, cwd })
  assert.deepEqual(planResume(entity, tmpdir()), { kind: 'resume', file, cwd: tmpdir() })
})

test('原 cwd 已不存在：409 cwd_missing 带原路径，带上新 cwd 就能续', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  t.after(() => {
    syncProcessRuntimes([])
    rmSync(home, { recursive: true, force: true })
  })
  const file = join(home, 'sessions', 'proj', 'resume-cwd-gone.jsonl')
  mkdirSync(join(home, 'sessions', 'proj'), { recursive: true })
  writeFileSync(file, '')
  const gone = join(home, 'deleted-cwd')
  const entity = registerBeat(home, 'resume-cwd-gone', gone, file)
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
    syncProcessRuntimes([])
    rmSync(home, { recursive: true, force: true })
    rmSync(cwd, { recursive: true, force: true })
  })
  const file = join(home, 'sessions', 'proj', 'resume-busy.jsonl')
  mkdirSync(join(home, 'sessions', 'proj'), { recursive: true })
  writeFileSync(file, '')
  const id = 'resume-busy'
  const otherPid = process.pid + 1
  const entity = registerBeat(home, id, cwd, file, otherPid, hostname())
  assert.deepEqual(planResume(entity), { kind: 'fork', file, cwd, sourceId: id })

  registerBeat(home, id, cwd, file, process.pid, hostname())
  assert.equal(planResume(entity).kind, 'resume')

  registerBeat(home, id, cwd, file, 1, 'other-host')
  assert.equal(planResume(entity).kind, 'resume')
})

test('文件已被外部删除：404 session_not_found', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'pi-resume-home-'))
  t.after(() => {
    syncProcessRuntimes([])
    rmSync(home, { recursive: true, force: true })
  })
  const file = join(home, 'sessions', 'proj', 'resume-gone.jsonl')
  const entity = registerBeat(home, 'resume-gone', tmpdir(), file)
  assert.throws(
    () => planResume(entity),
    (error: unknown) => error instanceof HomeError && error.code === 'session_not_found' && error.status === 404,
  )
})
