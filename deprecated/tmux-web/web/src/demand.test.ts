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
  expect(doc.title).toBe('tmux 终端')
  expect(doc.regions.length).toBeGreaterThan(0)
})

test('分区与需求一致', () => {
  const doc = parse(read('DEMAND.md'))
  const ids = new Set<string>()
  for (const id of regionIdsFromSource(read('web/src/TmuxSidebar.tsx'))) ids.add(id)
  expect([...check(ids, doc)]).toEqual([])
})

/**
 * 侧栏标题必须是模块名「终端」，不能是当前设备名。
 * 折叠后整节只剩这一行标题，标题被设备名顶掉时用户就再也找不回终端模块了。
 */
test('侧栏标题固定为「终端」，当前设备放在摘要项里', () => {
  const source = read('web/src/TmuxSidebar.tsx')
  expect(source).toContain('title="终端"')
  expect(source).not.toContain("title={activeTab?.device")
  expect(source).toContain("label: '设备'")
})
