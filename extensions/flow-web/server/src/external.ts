import { realpath, readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { FileLogStore } from 'ursi-flow'
import type { RunStatus, StoredRun } from 'ursi-flow'
import { parseFlow } from 'ursi-flow/core/runtime'
import { describe, type FlowDetail } from './flows.ts'
import type { RunView } from './runs.ts'
import { resolvePiTrajectoryFile } from './trajectory.ts'

const RUN_ID = /^[A-Za-z0-9][\w.-]{0,127}$/
const ACTIVE_STATUSES = new Set<RunStatus>(['running', 'awaiting_input', 'unconfirmed'])

export interface StepSessionInfo {
  stepId: string
  nodeRef: string
  sessionId?: string
  available: boolean
  source?: 'session' | 'stdout'
}

export interface ExternalRunPayload {
  flow: FlowDetail
  run: RunView
  stepSessions: Record<string, StepSessionInfo>
}

export async function assertAllowedExternalPath(
  targetPath: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const trimmed = targetPath.trim()
  if (!trimmed || !isAbsolute(trimmed)) {
    throw new ExternalPathError(400, '路径必须为非空绝对路径')
  }
  if (allowedRoots.length === 0) {
    throw new ExternalPathError(403, '未配置允许访问的外部运行根目录')
  }
  const normalizedTarget = await realpath(trimmed).catch(() => resolve(trimmed))
  for (const rawRoot of allowedRoots) {
    if (!rawRoot) continue
    const normalizedRoot = await realpath(rawRoot).catch(() => resolve(rawRoot))
    if (
      normalizedTarget === normalizedRoot ||
      normalizedTarget.startsWith(`${normalizedRoot}${sep}`)
    ) {
      return normalizedTarget
    }
  }
  throw new ExternalPathError(403, `路径不在允许的根目录范围内：${trimmed}`)
}

export function assertValidRunId(runId: string): string {
  const trimmed = runId.trim()
  if (!RUN_ID.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new ExternalPathError(400, `非法的 runId：${runId}`)
  }
  return trimmed
}

export async function readExternalRun(options: {
  runtimeDir: string
  runId: string
  flowFile?: string
  sessionDir?: string
  logDir?: string
}): Promise<ExternalRunPayload | null> {
  const store = new FileLogStore(options.runtimeDir)
  const stored = await store.load(options.runId).catch(() => undefined)
  if (!stored) return null

  const flow = await buildFlowDetail(stored, options.flowFile)
  const run = toExternalRunView(stored)

  const stepSessions: Record<string, StepSessionInfo> = {}
  const candidateSteps = new Map<string, { nodeRef: string; sessionId?: string }>()
  for (const ev of stored.events) {
    if (ev.type === 'node.entered' && ev.kind === 'agent') {
      candidateSteps.set(ev.stepId, { nodeRef: ev.nodeRef })
    } else if (ev.type === 'agent.replied') {
      const prev = candidateSteps.get(ev.stepId)
      candidateSteps.set(ev.stepId, {
        nodeRef: ev.nodeRef,
        sessionId: ev.sessionId ?? prev?.sessionId,
      })
    }
  }

  await Promise.all(
    [...candidateSteps.entries()].map(async ([stepId, meta]) => {
      const resolved = await resolvePiTrajectoryFile({
        runId: options.runId,
        stepId,
        sessionId: meta.sessionId,
        sessionDir: options.sessionDir,
        logDir: options.logDir,
      })
      stepSessions[stepId] = {
        stepId,
        nodeRef: meta.nodeRef,
        sessionId: resolved?.sessionId ?? meta.sessionId,
        available: resolved !== null,
        source: resolved?.source,
      }
    }),
  )

  return { flow, run, stepSessions }
}

async function buildFlowDetail(stored: StoredRun, flowFile?: string): Promise<FlowDetail> {
  const flowId = stored.header.flowId || 'external-flow'
  const path = stored.header.flowPath || flowFile || join(optionsDirOf(stored), 'FLOW.md')
  const base: FlowDetail = {
    id: flowId,
    dir: optionsDirOf(stored),
    path,
    startNodeRef: '',
    name: flowId,
    description: '',
    nodeCount: 0,
    variableCount: 0,
    valid: false,
    variables: [],
    nodes: [],
    parallels: [],
  }
  const flowText =
    stored.header.flowText ||
    (flowFile ? await readFile(flowFile, 'utf8').catch(() => '') : '')
  if (!flowText) {
    return { ...base, error: 'run.json 中缺少 flowText' }
  }
  try {
    return describe(parseFlow(flowText, flowId), base)
  } catch (error) {
    return { ...base, error: error instanceof Error ? error.message : String(error) }
  }
}

function optionsDirOf(stored: StoredRun): string {
  return stored.header.cwd || ''
}

function toExternalRunView(stored: StoredRun): RunView {
  const { header, snapshot, events } = stored
  return {
    runId: header.runId,
    flowId: header.flowId,
    ...(header.flowPath ? { flowPath: header.flowPath } : {}),
    ...(header.cwd ? { cwd: header.cwd } : {}),
    executor: header.executor,
    status: snapshot.status,
    startedAt: header.startedAt,
    updatedAt: snapshot.updatedAt,
    stepCount: snapshot.context.steps.length,
    variables: snapshot.context.variables,
    steps: snapshot.context.steps,
    ...(snapshot.pending ? { pending: snapshot.pending } : {}),
    ...(snapshot.failure ? { failure: snapshot.failure } : {}),
    events,
    active: ACTIVE_STATUSES.has(snapshot.status),
  }
}

export class ExternalPathError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}
