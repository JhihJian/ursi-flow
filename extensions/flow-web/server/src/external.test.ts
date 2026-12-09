import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FileLogStore } from 'ursi-flow'
import { ready } from 'ursi-flow/core'
import { assertAllowedExternalPath, readExternalRun } from './external.ts'
import { buildTrajectoryIndex, readTrajectoryRange, resolvePiTrajectoryFile } from './trajectory.ts'

test('external run and pi trajectory resolution', async () => {
  const root = await mkdtemp(join(tmpdir(), 'flow-web-external-'))
  try {
    const runtimeDir = join(root, '.ursi-flow')
    const sessionDir = join(root, 'pi-sessions')
    const logDir = join(root, 'logs')
    await mkdir(sessionDir, { recursive: true })
    await mkdir(logDir, { recursive: true })

    const runId = 'attempt-1'
    const stepId = 'step-1'
    const sessionId = 'sess-abc-123'
    const flowText = [
      '---',
      'name: Demo Flow',
      'description: Test',
      '---',
      '',
      '```mermaid',
      'flowchart TD',
      '  start((开始)) --> step_one[Step One]',
      '  step_one -->|done| finish((结束))',
      '```',
      '',
      '## Step One',
      '',
      '```新建Agent',
      'Do something',
      '```',
      '',
      '### done',
      '',
      'All good',
    ].join('\n')

    const store = new FileLogStore(runtimeDir)
    await store.create({
      runId,
      flowId: 'demo',
      cwd: root,
      flowText,
      executor: 'pi',
      variables: {},
      startedAt: '2026-12-09T00:00:00.000Z',
    })
    await store.append(runId, {
      runId,
      seq: 1,
      at: '2026-12-09T00:00:01.000Z',
      type: 'node.entered',
      stepId,
      nodeRef: 'step_one',
      nodeName: 'Step One',
      kind: 'agent',
      serve: 1,
      variables: {},
    })
    await store.append(runId, {
      runId,
      seq: 2,
      at: '2026-12-09T00:00:05.000Z',
      type: 'agent.replied',
      stepId,
      nodeRef: 'step_one',
      serve: 1,
      outcome: 'done',
      sessionId,
    })
    await store.saveSnapshot(runId, {
      status: 'completed',
      context: {
        ...ready(flowText, { flowId: 'demo' }).context,
        current: null,
      },
      seq: 2,
      updatedAt: '2026-12-09T00:00:05.000Z',
    })

    const sessionFile = join(sessionDir, `2026-12-09T00-00-01Z_${sessionId}.jsonl`)
    await writeFile(
      sessionFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: sessionId, timestamp: '2026-12-09T00:00:01.000Z' }),
        JSON.stringify({
          type: 'message',
          id: 'm1',
          parentId: null,
          timestamp: '2026-12-09T00:00:02.000Z',
          message: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
        }),
        JSON.stringify({
          type: 'message',
          id: 'm2',
          parentId: 'm1',
          timestamp: '2026-12-09T00:00:03.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'world' }] },
        }),
      ].join('\n') + '\n',
    )

    await assert.rejects(() => assertAllowedExternalPath('/etc/passwd', [root]))
    assert.equal(await assertAllowedExternalPath(runtimeDir, [root]), runtimeDir)

    const external = await readExternalRun({ runtimeDir, runId, sessionDir, logDir })
    assert.ok(external)
    assert.equal(external.flow.valid, true)
    assert.equal(external.run.status, 'completed')
    assert.equal(external.stepSessions[stepId]?.sessionId, sessionId)
    assert.equal(external.stepSessions[stepId]?.available, true)
    assert.equal(external.stepSessions[stepId]?.source, 'session')

    const resolved = await resolvePiTrajectoryFile({ runId, stepId, sessionId, sessionDir, logDir })
    assert.ok(resolved)
    const idx = await buildTrajectoryIndex(resolved.filePath, resolved.sessionId, resolved.source)
    assert.equal(idx.turns.length, 1)
    assert.equal(idx.lines.length, 3)

    const range = await readTrajectoryRange(resolved.filePath, 0, idx.len)
    assert.ok(!('outOfRange' in range))
    assert.equal(range.data.length, idx.len)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
