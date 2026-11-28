import assert from 'node:assert/strict'
import test from 'node:test'
import {
  getEntity,
  pruneHeartbeatPlaceholders,
  syncProcessRuntimes,
  syncRuntime,
  upsertDisk,
  externalOrigin,
  type DiskRow,
  type RuntimeSnapshot,
} from '../src/sessions/registry.ts'

/**
 * 分叉链（parentFile）与心跳占位清理。
 *
 * parentFile 有三条写入路径：扫描认领、运行中补写、运行时 mint；心跳占位走第四条
 * （ProcessSessionHint）。清理是扫描驱动的：只删「无磁盘事实、无运行态、文件在
 * 本扫描根下、且不在本次扫描结果里」的 discovered 实体。
 */

const disk = (id: string, over: Partial<DiskRow> = {}): DiskRow => ({
  id,
  path: `/pi/sessions/${id}.jsonl`,
  projectDir: 'alpha',
  projectKey: '/demo/alpha',
  projectName: 'alpha',
  cwd: '/demo/alpha',
  parentFile: null,
  firstMessage: '你好',
  messageCount: 1,
  created: 1,
  modified: 1,
  size: 100,
  format: 'pi',
  detailsPending: false,
  ...over,
})

const snap = (sessionId: string, over: Partial<RuntimeSnapshot> = {}): RuntimeSnapshot => ({
  sessionId,
  kind: 'chat',
  homePath: '/pi',
  filePath: `/pi/sessions/${sessionId}.jsonl`,
  cwd: '/demo/alpha',
  toState: 'ready',
  instanceId: `inst-${sessionId}`,
  ...over,
})

const PARENT = '/pi/sessions/parent.jsonl'

test('扫描认领：DiskRow 的 parentFile 写进实体', () => {
  const entity = upsertDisk(externalOrigin('/pi/sessions'), disk('child-a', { parentFile: PARENT }))
  assert.equal(entity.parentFile, PARENT)
})

test('运行中实体：parentFile 缺失时补写，已有时不覆盖', () => {
  // 先 mint 一个运行中实体（parentFile 已填），再让扫描走运行中分支。
  const minted = syncRuntime(snap('child-b', { parentFile: PARENT }))
  assert.equal(minted.parentFile, PARENT)
  // 扫描不改已填的值：文件头事实以先到者为准。
  const after = upsertDisk(externalOrigin('/pi/sessions'), disk('child-b', { parentFile: '/other/parent.jsonl' }))
  assert.equal(after.parentFile, PARENT)
})

test('运行中实体 parentFile 为 null 时由扫描补上（占用分叉的运行时会话）', () => {
  syncRuntime(snap('child-c'))
  assert.equal(getEntity('child-c').parentFile, null)
  const after = upsertDisk(externalOrigin('/pi/sessions'), disk('child-c', { parentFile: PARENT }))
  assert.equal(after.parentFile, PARENT)
})

test('心跳占位带 parentSessionFile；扫描认领后保留', () => {
  syncProcessRuntimes([
    {
      sessionId: 'sub-1',
      hint: { sessionFile: '/pi/sessions/sub-1.jsonl', cwd: '/demo/alpha', parentSessionFile: PARENT },
      fact: { instanceId: 'process:h:1:sub-1', origin: 'process', host: 'h', pid: 1, status: 'running', updatedAt: 1 },
    },
  ])
  assert.equal(getEntity('sub-1').parentFile, PARENT)
  // 扫描认领（discovered 占位被整写）：心跳给的分叉链与磁盘头一致，值不变。
  const claimed = upsertDisk(externalOrigin('/pi/sessions'), disk('sub-1', { parentFile: PARENT }))
  assert.equal(claimed.parentFile, PARENT)
})

test('占位清理：删掉失联占位，不碰真实会话与带运行态的实体', () => {
  // 失联占位：心跳先登记，下一轮合流它不在清单里（进程退出或会话结束），
  // process 运行态被替换为空，磁盘事实仍为 null。
  syncProcessRuntimes([
    {
      sessionId: 'ghost',
      hint: { sessionFile: '/pi/sessions/ghost.jsonl', cwd: '/demo/alpha' },
      fact: { instanceId: 'process:h:2:ghost', origin: 'process', host: 'h', pid: 2, status: 'running', updatedAt: 1 },
    },
  ])
  syncProcessRuntimes([])
  assert.ok(getEntity('ghost'))
  pruneHeartbeatPlaceholders('/pi/sessions', new Set(['/pi/sessions/child.jsonl']))
  assert.equal(getEntity('ghost'), null)

  // 真实会话：扫描结果里有它的路径，不删。
  upsertDisk(externalOrigin('/pi/sessions'), disk('kept'))
  pruneHeartbeatPlaceholders('/pi/sessions', new Set(['/pi/sessions/kept.jsonl']))
  assert.ok(getEntity('kept'))

  // 带运行态的 discovered 实体（扫描还没认领的活会话），不删。
  syncProcessRuntimes([
    {
      sessionId: 'alive',
      hint: { sessionFile: '/pi/sessions/alive.jsonl', cwd: '/demo/alpha' },
      fact: { instanceId: 'process:h:3:alive', origin: 'process', host: 'h', pid: 3, status: 'running', updatedAt: 1 },
    },
  ])
  pruneHeartbeatPlaceholders('/pi/sessions', new Set())
  assert.ok(getEntity('alive'))
})

test('占位清理只作用于扫描根前缀，别的根不受影响', () => {
  syncProcessRuntimes([
    {
      sessionId: 'elsewhere',
      hint: { sessionFile: '/other-root/elsewhere.jsonl', cwd: '/other' },
      fact: { instanceId: 'process:h:4:elsewhere', origin: 'process', host: 'h', pid: 4, status: 'running', updatedAt: 1 },
    },
  ])
  syncProcessRuntimes([])
  pruneHeartbeatPlaceholders('/pi/sessions', new Set())
  assert.ok(getEntity('elsewhere'))
  // 清它自己的扫描根才删。
  pruneHeartbeatPlaceholders('/other-root', new Set())
  assert.equal(getEntity('elsewhere'), null)
})
