import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { checkWorklogDir } from '../src/core/check.ts'
import { parseDirName, parseOutline, validateOutlineStructure } from '../src/core/parse.ts'
import {
  createWorklog,
  finishWorklog,
  getWorklogDetail,
  listWorklogs,
  readWorklogFile,
} from '../src/core/store.ts'
import { createWorklogServer } from '../src/server.ts'

async function withTempDirAsync(fn: (dir: string) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'worklog-test-'))
  try {
    await fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('parseDirName handles project, end date, hyphenated topic, and invalid names', () => {
  assert.deepEqual(parseDirName('20261230-ursiflow-工作日报web开发'), {
    raw: '20261230-ursiflow-工作日报web开发',
    valid: true,
    startDate: '2026-12-30',
    endDate: undefined,
    project: 'ursiflow',
    topic: '工作日报web开发',
  })

  assert.deepEqual(parseDirName('20261230-ursiflow-工作日报-web-20261231'), {
    raw: '20261230-ursiflow-工作日报-web-20261231',
    valid: true,
    startDate: '2026-12-30',
    endDate: '2026-12-31',
    project: 'ursiflow',
    topic: '工作日报-web',
  })

  assert.deepEqual(parseDirName('20261230-内网dns排查'), {
    raw: '20261230-内网dns排查',
    valid: true,
    startDate: '2026-12-30',
    endDate: undefined,
    project: undefined,
    topic: '内网dns排查',
  })

  assert.equal(parseDirName('invalid-dir').valid, false)
  assert.equal(parseDirName('20261399-bad-date').valid, false)
})

test('parseOutline and validateOutlineStructure verify metadata and section order', () => {
  const valid = `---
status: done
start: 2026-12-30
end: 2026-12-31
project: ursiflow
title: 工作日报web开发
---

## 完结总结

完成 v0.1.0 交付。

## 意图与目标

- 替换复杂的 todo-web

## 时间线

- 2026-12-30 13:00 完成设计
- 2026-12-31 完成验收

## 相关文件索引

- [设计](./design.md)
`
  const parsed = parseOutline(valid)
  assert.equal(parsed.meta.status, 'done')
  assert.equal(parsed.timeline.length, 2)
  assert.equal(validateOutlineStructure(parsed).length, 0)

  const outOfOrder = `---
status: active
---

## 意图与目标

x

## 完结总结

x

## 时间线

- 2026-12-30 x

## 相关文件索引

x
`
  const orderIssues = validateOutlineStructure(parseOutline(outOfOrder))
  assert.ok(orderIssues.some((i) => i.code === 'SECTION_ORDER'))

  const badStatus = `---
status: unknown
---

## 完结总结
`
  const badIssues = validateOutlineStructure(parseOutline(badStatus))
  assert.ok(badIssues.some((i) => i.code === 'INVALID_STATUS'))
  assert.ok(badIssues.some((i) => i.code === 'MISSING_SECTION'))
})

test('checkWorklogDir enforces recursive reachability, catches broken/outside links, and ignores code blocks', async () => {
  await withTempDirAsync(async (root) => {
    const dirName = '20261230-ursiflow-递归索引测试'
    const dirPath = path.join(root, dirName)
    mkdirSync(path.join(dirPath, 'notes'), { recursive: true })

    writeFileSync(
      path.join(dirPath, 'OUTLINE.md'),
      `---
status: active
start: 2026-12-30
project: ursiflow
title: 递归索引测试
---

## 完结总结

验证中。

## 意图与目标

- 递归可达

## 时间线

- 2026-12-30 开始

## 相关文件索引

- [设计](./design.md)
\`\`\`md
[假链接](./not-exists.md)
\`\`\`
行内代码 \`[假链接2](../escape.md)\`
`,
      'utf-8',
    )
    writeFileSync(path.join(dirPath, 'design.md'), '继续指向 [细节](./notes/detail.md)\n', 'utf-8')
    writeFileSync(path.join(dirPath, 'notes/detail.md'), '# 细节\n', 'utf-8')
    writeFileSync(path.join(dirPath, 'notes/orphan.md'), '# 孤立文件\n', 'utf-8')

    const res = checkWorklogDir(dirPath, dirName)
    assert.equal(res.errorCount, 0)
    assert.deepEqual(res.reachableFiles, ['OUTLINE.md', 'design.md', 'notes/detail.md'])
    assert.deepEqual(res.unreachableFiles, ['notes/orphan.md'])
    assert.ok(res.issues.some((i) => i.code === 'UNREACHABLE'))

    writeFileSync(
      path.join(dirPath, 'notes/detail.md'),
      '断链 [missing](./missing.md) 与越界 [outside](../../secret.md)\n',
      'utf-8',
    )
    const res2 = checkWorklogDir(dirPath, dirName)
    assert.ok(res2.issues.some((i) => i.code === 'BROKEN_LINK'))
    assert.ok(res2.issues.some((i) => i.code === 'OUTSIDE_DIR'))
  })
})

test('create, finish, list, readWorklogFile and HTTP API work end-to-end', async () => {
  await withTempDirAsync(async (root) => {
    const created = createWorklog(root, {
      topic: '工作日报web开发',
      project: 'ursiflow',
      start: '2026-12-30',
    })
    assert.equal(created.dirName, '20261230-ursiflow-工作日报web开发')

    const list1 = listWorklogs(root, { status: 'active', project: 'ursiflow' })
    assert.equal(list1.length, 1)
    assert.equal(list1[0].errorCount, 0)

    const finished = finishWorklog(root, created.dirName, '2026-12-31')
    assert.equal(finished.newDirName, '20261230-ursiflow-工作日报web开发-20261231')

    const detail = getWorklogDetail(root, finished.newDirName)
    assert.ok(detail)
    assert.equal(detail.status, 'done')
    assert.equal(detail.endDate, '2026-12-31')

    assert.equal(readWorklogFile(root, finished.newDirName, '../../etc/passwd'), null)
    assert.ok(readWorklogFile(root, finished.newDirName, 'OUTLINE.md'))

    const server = createWorklogServer({ rootDir: root })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      assert.ok(addr && typeof addr === 'object')
      const base = `http://127.0.0.1:${addr.port}`

      const health = (await fetch(`${base}/api/health`).then((r) => r.json())) as {
        ok: boolean
        count: number
      }
      assert.equal(health.ok, true)
      assert.equal(health.count, 1)

      const listRes = (await fetch(`${base}/api/worklogs?date=2026-12-30`).then((r) =>
        r.json(),
      )) as { items: unknown[] }
      assert.equal(listRes.items.length, 1)

      const encodedId = encodeURIComponent(finished.newDirName)
      const detailRes = (await fetch(`${base}/api/worklogs/${encodedId}`).then((r) =>
        r.json(),
      )) as { id: string }
      assert.equal(detailRes.id, finished.newDirName)

      const badFile = await fetch(`${base}/api/worklogs/${encodedId}/file?path=..%2F..%2Fetc%2Fpasswd`)
      assert.equal(badFile.status, 404)
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
