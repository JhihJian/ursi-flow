import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { test } from 'node:test'
import { createSqliteQuery, SqliteQueryError, type Exec } from '../src/index.ts'

test('buildArgs: 通过 sqlite3 -readonly -json 查询，文件名作为相对路径参数', async () => {
  let seen: { cwd: string; command: string; args: string[] } | null = null
  const exec: Exec = async (cwd, command, args = []) => {
    seen = { cwd, command, args }
    return { exitCode: 0, stdout: '[{"id":1,"name":"alpha"}]', stderr: '', timedOut: false }
  }
  const res = await createSqliteQuery(exec)('file:///data', ['sub', 'x.db'], 'SELECT id, name FROM items')
  assert.deepEqual(res, [{ id: 1, name: 'alpha' }])
  assert.deepEqual(seen, { cwd: 'file:///data', command: 'sqlite3', args: ['-readonly', '-json', './sub/x.db', 'SELECT id, name FROM items'] })
})

test('空输出（零行）返回空数组', async () => {
  const exec: Exec = async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false })
  assert.deepEqual(await createSqliteQuery(exec)('file:///d', ['x.db'], 'SELECT 1 WHERE 0'), [])
})

test('sqlite3 缺失、SQL 错误、非法路径段分别报错', async () => {
  const missing: Exec = async () => ({ exitCode: 127, stdout: '', stderr: 'sqlite3: not found', timedOut: false })
  await assert.rejects(createSqliteQuery(missing)('file:///d', ['x.db'], 'SELECT 1'), (e: SqliteQueryError) => e.code === 'sqlite_unavailable')
  const bad: Exec = async () => ({ exitCode: 1, stdout: '', stderr: 'Error: no such table: t\n', timedOut: false })
  await assert.rejects(createSqliteQuery(bad)('file:///d', ['x.db'], 'SELECT * FROM t'), (e: SqliteQueryError) => e.code === 'bad_request')
  await assert.rejects(createSqliteQuery(bad)('file:///d', ['..', 'x.db'], 'SELECT 1'), (e: SqliteQueryError) => e.code === 'bad_request')
  await assert.rejects(createSqliteQuery(bad)('file:///d', [], 'SELECT 1'), (e: SqliteQueryError) => e.code === 'bad_request')
  await assert.rejects(createSqliteQuery(bad)('file:///d', ['x.db'], '.shell id'), (e: SqliteQueryError) => e.code === 'bad_request')
  await assert.rejects(createSqliteQuery(bad)('file:///d', ['x.db'], '  '), (e: SqliteQueryError) => e.code === 'bad_request')
})

// 真实 sqlite3 的用例：本机没有 sqlite3 时跳过
const hasSqlite = await new Promise<boolean>((r) => execFile('sqlite3', ['-version'], (e) => r(!e)))

test('真实 sqlite3：读取成功，写语句必须失败且库不变', { skip: !hasSqlite }, async (t) => {
  const fs = await import('node:fs')
  const os = await import('node:os')
  const path = await import('node:path')
  const { promisify } = await import('node:util')
  const run = promisify(execFile)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ursi-sqlite-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  await run('sqlite3', [path.join(dir, 't.db'), 'CREATE TABLE items(id INTEGER, name TEXT); INSERT INTO items VALUES (1, "alpha");'])
  const exec: Exec = async (cwdUri, command, args = [], timeoutMs) => {
    try {
      const { stdout, stderr } = await run(command, args, { cwd: cwdUri.replace(/^file:\/\//, ''), timeout: timeoutMs })
      return { exitCode: 0, stdout, stderr, timedOut: false }
    } catch (e) {
      const err = e as { code?: number; stdout?: string; stderr?: string }
      return { exitCode: err.code ?? -1, stdout: err.stdout ?? '', stderr: err.stderr ?? '', timedOut: false }
    }
  }
  const query = createSqliteQuery(exec)
  assert.deepEqual(await query(`file://${dir}`, ['t.db'], 'SELECT id, name FROM items'), [{ id: 1, name: 'alpha' }])
  const before = fs.readFileSync(path.join(dir, 't.db'))
  for (const sql of ['INSERT INTO items VALUES (2, "b")', 'DROP TABLE items']) {
    await assert.rejects(query(`file://${dir}`, ['t.db'], sql), SqliteQueryError)
  }
  assert.deepEqual(fs.readFileSync(path.join(dir, 't.db')), before)
})
