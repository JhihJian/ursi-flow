import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { check, parse, regionIdsFromSource } from '@demand/core'

/**
 * DEMAND.md 的节与页面上的分区双向一致。
 * 改了分区属性或 DEMAND.md 的任何一边，这里会红。
 */
const moduleRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

const read = (path: string) => readFileSync(resolve(moduleRoot, path), 'utf8')

test('DEMAND.md 可解析', () => {
  const doc = parse(read('DEMAND.md'))
  expect(doc.title).toBe('Pi 工作台')
  expect(doc.regions.length).toBeGreaterThan(0)
})

test('分区与需求一致', () => {
  const doc = parse(read('DEMAND.md'))
  const files = ['web/src/views/config/components/Nav.tsx', 'web/src/views/sessions/components/SessionsPanel.tsx']
  const ids = new Set<string>()
  for (const file of files) for (const id of regionIdsFromSource(read(file))) ids.add(id)
  expect([...check(ids, doc)]).toEqual([])
})
