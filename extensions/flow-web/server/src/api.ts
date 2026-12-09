import { readFile } from 'node:fs/promises'
import type http from 'node:http'
import {
  buildEntityUri,
  parseEntityUri,
  tryParseEntityUri,
  type EntityCard,
  type EntityMeta,
  type EntityUri,
  type ObjectStatus,
} from '@ursi/entity'
import { EngineError } from 'ursi-flow'
import type { FlowVariables } from 'ursi-flow'
import { FlowHomeError, pathsOf, readSettings, writeSettings } from './config.ts'
import { listFlows, readFlow } from './flows.ts'
import { readBody, sendError, sendJson } from '@ursi/http-server'
import {
  assertAllowedExternalPath,
  assertValidRunId,
  ExternalPathError,
  readExternalRun,
} from './external.ts'
import { createRunService } from './runs.ts'
import {
  buildTrajectoryIndex,
  readTrajectoryRange,
  resolvePiTrajectoryFile,
} from './trajectory.ts'

export interface ApiHandlerOptions {
  allowedRoots?: readonly string[]
}

function defaultAllowedRoots(): string[] {
  const raw = process.env.FLOW_WEB_ALLOWED_ROOTS ?? ''
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

/**
 * 同源 API。路由按前缀与路径段精确匹配，不做模糊匹配，
 * 避免把 /api/runs/<id>/confirm 这类写操作误当成查询。
 */
export function createApiHandler(stateDir: string, options: ApiHandlerOptions = {}) {
  const allowedRoots = options.allowedRoots ? [...options.allowedRoots] : defaultAllowedRoots()
  const runs = createRunService({ runsRoot: pathsOf(stateDir).runsRoot })
  const executorList = () =>
    runs.executors().map((adapter) => ({
      id: adapter.id,
      title: adapter.title,
      description: adapter.description,
    }))

  return async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<boolean> {
    if (!pathname.startsWith('/api/')) return false
    try {
      const method = req.method ?? 'GET'
      const segments = pathname.slice('/api/'.length).split('/').filter(Boolean)

      if (segments[0] === 'config' && segments.length === 1) {
        if (method === 'GET') {
          const settings = await readSettings(stateDir)
          sendJson(res, 200, {
            flowHome: settings.flowHome,
            stateDir,
            runsRoot: pathsOf(stateDir).runsRoot,
            executors: executorList(),
            defaultExecutor: runs.defaultExecutor(),
          })
          return true
        }
        if (method === 'PUT') {
          const body = await jsonBody(req)
          const flowHome = typeof body.flowHome === 'string' ? body.flowHome : ''
          if (flowHome.trim() === '') throw new HttpError(400, '缺少 flowHome')
          const settings = await writeSettings(stateDir, { flowHome })
          sendJson(res, 200, {
            flowHome: settings.flowHome,
            stateDir,
            runsRoot: pathsOf(stateDir).runsRoot,
            executors: executorList(),
            defaultExecutor: runs.defaultExecutor(),
          })
          return true
        }
        throw new HttpError(405, '不支持的方法')
      }

      if (segments[0] === 'external') {
        if (method !== 'GET') throw new HttpError(405, '不支持的方法')
        const url = new URL(req.url ?? '/', 'http://localhost')
        const rawRuntimeDir = url.searchParams.get('runtimeDir') ?? ''
        const rawRunId = url.searchParams.get('runId') ?? ''
        const rawSessionDir = url.searchParams.get('sessionDir') ?? ''
        const rawLogDir = url.searchParams.get('logDir') ?? ''
        const rawFlowFile = url.searchParams.get('flowFile') ?? ''

        const runId = assertValidRunId(rawRunId)
        const runtimeDir = rawRuntimeDir
          ? await assertAllowedExternalPath(rawRuntimeDir, allowedRoots)
          : ''
        const sessionDir = rawSessionDir
          ? await assertAllowedExternalPath(rawSessionDir, allowedRoots)
          : undefined
        const logDir = rawLogDir
          ? await assertAllowedExternalPath(rawLogDir, allowedRoots)
          : undefined
        const flowFile = rawFlowFile
          ? await assertAllowedExternalPath(rawFlowFile, allowedRoots)
          : undefined

        if (segments[1] === 'run' && segments.length === 2) {
          if (!runtimeDir) throw new HttpError(400, '缺少 runtimeDir')
          const payload = await readExternalRun({
            runtimeDir,
            runId,
            flowFile,
            sessionDir,
            logDir,
          })
          if (!payload) throw new HttpError(404, `外部运行不存在：${runId}`)
          sendJson(res, 200, payload)
          return true
        }

        if (segments[1] === 'trajectory' && segments.length === 3) {
          const stepId = url.searchParams.get('stepId') ?? ''
          const sessionId = url.searchParams.get('sessionId') ?? undefined
          if (!stepId && !sessionId) {
            throw new HttpError(400, '缺少 stepId 或 sessionId')
          }
          const resolved = await resolvePiTrajectoryFile({
            runId,
            stepId,
            sessionId,
            sessionDir,
            logDir,
          })
          if (!resolved) {
            throw new HttpError(404, `未找到步骤对应的会话轨迹：${stepId || sessionId}`)
          }

          if (segments[2] === 'index') {
            const index = await buildTrajectoryIndex(
              resolved.filePath,
              resolved.sessionId,
              resolved.source,
            )
            sendJson(res, 200, index)
            return true
          }

          if (segments[2] === 'range') {
            const start = Number(url.searchParams.get('start') ?? '0')
            const end = Number(url.searchParams.get('end') ?? '0')
            const range = await readTrajectoryRange(resolved.filePath, start, end)
            if ('outOfRange' in range) {
              res.writeHead(416, {
                'Content-Range': `bytes */${range.total}`,
                'Cache-Control': 'no-store',
              })
              res.end()
              return true
            }
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(range.data.length),
              'X-Content-Range': `bytes ${range.start}-${range.end}/${range.total}`,
              'Cache-Control': 'no-store',
            })
            res.end(range.data)
            return true
          }
        }
        throw new HttpError(404, '接口不存在')
      }

      if (segments[0] === 'flows') {
        const home = (await readSettings(stateDir)).flowHome
        if (segments.length === 1) {
          if (method !== 'GET') throw new HttpError(405, '不支持的方法')
          sendJson(res, 200, { flowHome: home, flows: await listFlows(home) })
          return true
        }
        if (segments.length === 2) {
          if (method !== 'GET') throw new HttpError(405, '不支持的方法')
          sendJson(res, 200, { flow: await readFlow(home, segments[1]) })
          return true
        }
        throw new HttpError(404, '接口不存在')
      }

      if (segments[0] === 'entity') {
        const runStatusToObjectStatus = (status: string): ObjectStatus => {
          if (status === 'running' || status === 'waiting' || status === 'waiting_confirm') {
            return 'in_progress'
          }
          if (status === 'pending' || status === 'queued') return 'pending'
          return 'completed'
        }

        const runToCard = (r: Awaited<ReturnType<typeof runs.list>>[number]): EntityCard => ({
          uri: buildEntityUri({ app: 'flow', entityType: 'object', kind: 'run', localId: r.runId }),
          app: 'flow',
          entityType: 'object',
          kind: 'run',
          status: runStatusToObjectStatus(r.status),
          title: `${r.flowId} · ${r.runId.slice(0, 8)}`,
          badges: [
            { label: r.status, tone: r.status === 'running' ? 'strong' : 'neutral' },
            { label: r.executor, tone: 'muted' },
          ],
          fields: [{ key: 'steps', label: '步骤数', value: String(r.stepCount), format: 'mono' }],
          createdAt: r.startedAt,
          updatedAt: r.updatedAt,
        })

        if (segments[1] === 'meta' && segments.length === 2 && method === 'GET') {
          const meta: EntityMeta = {
            app: 'flow',
            title: 'Flow',
            primaryObjectKind: 'run',
            objectKinds: [{ kind: 'run', label: '流程运行' }],
            itemKinds: [{ kind: 'step', label: '流程步骤' }],
          }
          sendJson(res, 200, meta)
          return true
        }

        if (segments[1] === 'objects' && segments.length === 2 && method === 'GET') {
          const sp = new URL(req.url ?? '/', 'http://localhost').searchParams
          const statusParam = sp.getAll('status')
          const queryParam = (sp.get('query') ?? '').trim().toLowerCase()
          const limit = Number(sp.get('limit') ?? '50')
          const list = await runs.list(100)
          const cards: EntityCard[] = []
          for (const r of list) {
            const card = runToCard(r)
            if (statusParam.length > 0 && card.entityType === 'object' && !statusParam.includes(card.status)) {
              continue
            }
            if (queryParam && !card.title.toLowerCase().includes(queryParam)) continue
            cards.push(card)
            if (cards.length >= limit) break
          }
          sendJson(res, 200, cards)
          return true
        }

        if (segments[1] === 'resolve' && segments.length === 2 && method === 'POST') {
          const body = await jsonBody(req)
          const uris = Array.isArray(body.uris) ? (body.uris as EntityUri[]) : []
          const cards: EntityCard[] = []
          const missing: EntityUri[] = []
          for (const rawUri of uris) {
            const parsed = tryParseEntityUri(rawUri)
            if (!parsed || parsed.app !== 'flow' || parsed.kind !== 'run') {
              missing.push(rawUri)
              continue
            }
            const view = await runs.view(parsed.localId)
            if (view) cards.push(runToCard(view))
            else missing.push(rawUri)
          }
          sendJson(res, 200, { cards, relations: [], missing })
          return true
        }

        if (segments[1] === 'run' && segments.length === 2 && method === 'POST') {
          const body = await jsonBody(req)
          if (typeof body.caller !== 'string' || !body.caller) {
            throw new HttpError(400, '缺少 caller 实体 URI')
          }
          parseEntityUri(body.caller)
          const flowId = typeof body.flowId === 'string' ? body.flowId : ''
          if (!flowId) throw new HttpError(400, '缺少 flowId')
          const home = (await readSettings(stateDir)).flowHome
          const flow = await readFlow(home, flowId)
          if (!flow.valid) throw new HttpError(400, flow.error ?? 'Flow 不可执行')
          const { runId } = await runs.start({
            flow: { id: flow.id, text: await readFileText(flow.path), path: flow.path },
            variables: isPlainObject(body.variables) ? (body.variables as FlowVariables) : {},
            ...(typeof body.executor === 'string' && body.executor ? { executor: body.executor } : {}),
            ...(typeof body.cwd === 'string' && body.cwd ? { cwd: body.cwd } : {}),
          })
          const uri = buildEntityUri({ app: 'flow', entityType: 'object', kind: 'run', localId: runId })
          sendJson(res, 202, { entity: uri, entityType: 'object', data: { runId } })
          return true
        }
      }

      if (segments[0] === 'runs') {
        if (segments.length === 1) {
          if (method === 'GET') {
            const limit = Number(
              new URL(req.url ?? '/', 'http://localhost').searchParams.get('limit') ??
                100,
            )
            sendJson(res, 200, {
              runs: await runs.list(Number.isFinite(limit) ? limit : 100),
            })
            return true
          }
          if (method !== 'POST') throw new HttpError(405, '不支持的方法')
          const body = await jsonBody(req)
          const flowId = typeof body.flowId === 'string' ? body.flowId : ''
          if (flowId === '') throw new HttpError(400, '缺少 flowId')
          const home = (await readSettings(stateDir)).flowHome
          const flow = await readFlow(home, flowId)
          if (!flow.valid) throw new HttpError(400, flow.error ?? 'Flow 不可执行')
          if (body.variables !== undefined && !isPlainObject(body.variables))
            throw new HttpError(400, 'variables 必须是对象')
          const { runId } = await runs.start({
            flow: { id: flow.id, text: await readFileText(flow.path), path: flow.path },
            variables: (body.variables as FlowVariables | undefined) ?? {},
            ...(typeof body.executor === 'string' && body.executor !== ''
              ? { executor: body.executor }
              : {}),
            ...(typeof body.cwd === 'string' && body.cwd !== ''
              ? { cwd: body.cwd }
              : {}),
          })
          sendJson(res, 202, { runId })
          return true
        }
        const runId = segments[1]
        if (segments.length === 2) {
          if (method !== 'GET') throw new HttpError(405, '不支持的方法')
          const view = await runs.view(runId)
          if (view === undefined) throw new HttpError(404, `运行不存在：${runId}`)
          sendJson(res, 200, { run: view })
          return true
        }
        if (segments.length === 3) {
          if (method !== 'POST') throw new HttpError(405, '不支持的方法')
          const body = await jsonBody(req)
          if (segments[2] === 'confirm') {
            const stepId = typeof body.stepId === 'string' ? body.stepId : ''
            const result = typeof body.result === 'string' ? body.result : ''
            if (stepId === '' || result === '')
              throw new HttpError(400, '确认需要 stepId 与 result')
            sendJson(res, 200, { run: await runs.confirm(runId, stepId, result) })
            return true
          }
          if (segments[2] === 'resume') {
            sendJson(res, 200, { run: await runs.resume(runId) })
            return true
          }
          if (segments[2] === 'stop') {
            const reason = typeof body.reason === 'string' ? body.reason : undefined
            sendJson(res, 200, { run: await runs.stop(runId, reason) })
            return true
          }
        }
        throw new HttpError(404, '接口不存在')
      }

      throw new HttpError(404, '接口不存在')
    } catch (error) {
      respondWithError(res, error)
      return true
    }
  }
}

class HttpError extends Error {
  readonly status: number

  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function respondWithError(res: http.ServerResponse, error: unknown): void {
  if (error instanceof ExternalPathError) {
    sendError(res, error.status, 'invalid', error.message)
    return
  }
  if (error instanceof HttpError) {
    sendError(res, error.status, 'invalid', error.message)
    return
  }
  if (error instanceof FlowHomeError) {
    sendError(res, error.status, 'invalid', error.message)
    return
  }
  if (error instanceof EngineError) {
    const status =
      error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 400
    sendError(res, status, error.code, error.message)
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  sendError(res, 500, 'internal', message)
}

async function jsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req, 1024 * 1024)
  if (raw.trim() === '') return {}
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, '请求体不是有效 JSON')
  }
  if (!isPlainObject(parsed)) throw new HttpError(400, '请求体必须是 JSON 对象')
  return parsed
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readFileText(path: string): Promise<string> {
  return readFile(path, 'utf8')
}
