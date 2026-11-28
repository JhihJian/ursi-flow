import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { check, parse, regionIdsFromSource } from '@demand/core'

/**
 * DEMAND.md 的节与页面上的分区双向一致。
 * 改了分区属性或 DEMAND.md 的任何一边，这里会红。
 */
// 这个文件在 src/ 下，DEMAND.md 与 src/ 同级。
const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const read = (path: string) => readFileSync(resolve(moduleRoot, path), 'utf8')

test('DEMAND.md 可解析', () => {
  const doc = parse(read('DEMAND.md'))
  assert.equal(doc.title, 'ursi 工作台')
  assert.ok(doc.regions.length > 0)
})

test('分区与需求一致', () => {
  const doc = parse(read('DEMAND.md'))
  const files = ['src/registry.tsx', 'src/App.tsx', '../../packages/workspace-shell/src/shell.tsx']
  const ids = new Set<string>()
  for (const file of files) for (const id of regionIdsFromSource(read(file))) ids.add(id)
  assert.deepEqual([...check(ids, doc)], [])
})
