import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  buildEntityUri,
  parseEntityUri,
  tryParseEntityUri,
  type EntityCard,
  type EntityMeta,
  type EntityUri,
  type ObjectStatus,
} from '@ursi/entity'
import { homes } from '../config/registry.ts'
import { route } from '../http/router.ts'
import { getEntity, listEntities, markWebOriginated, syncRuntime } from '../sessions/registry.ts'
import { HomeError, resolveRequestedHome } from '../shared/pi-home.ts'
import { statePaths } from '../state.ts'
import { tuiInstanceIdOf } from './pty-bridge.ts'
import { resolvePiCwdUri } from './remote.ts'
import { startSessionTask } from './session-task.ts'

function mapStateToObjectStatus(state: string, hasPrompt: boolean): ObjectStatus {
  if (state === 'running' || state === 'waiting') return 'in_progress'
  if ((state === 'ready' || state === 'idle') && !hasPrompt) return 'pending'
  return 'completed'
}

async function resolveDefaultHome(candidate?: unknown): Promise<string> {
  if (typeof candidate === 'string' && candidate.trim()) {
    return resolveRequestedHome(candidate)
  }
  const first = homes.list()[0]
  if (first) return resolveRequestedHome(first.path)
  return resolveRequestedHome('~/.pi/agent')
}

route('GET', '/api/entity/meta', 'none', async (): Promise<EntityMeta> => ({
  app: 'pi',
  title: 'Pi',
  primaryObjectKind: 'session',
  objectKinds: [{ kind: 'session', label: 'Pi 会话' }],
  itemKinds: [{ kind: 'prompt', label: '单次问答' }],
}))

route('GET', '/api/entity/objects', 'none', async ({ url }) => {
  const statusParam = url.searchParams.getAll('status')
  const queryParam = (url.searchParams.get('query') ?? '').trim().toLowerCase()
  const locationParam = url.searchParams.get('locationUri') ?? ''
  const limit = Number(url.searchParams.get('limit') ?? '50')

  const entities = listEntities({})
  const cards: EntityCard[] = []
  for (const s of entities) {
    const status = mapStateToObjectStatus(s.state, Boolean(s.firstMessage))
    if (statusParam.length > 0 && !statusParam.includes(status)) continue
    if (locationParam && s.cwd !== locationParam) continue
    const title = s.title || s.firstMessage || `Pi ${s.id.slice(0, 8)}`
    if (queryParam && !title.toLowerCase().includes(queryParam)) continue
    const startedAt = s.telemetry.startedAt
    const updatedAt = s.disk?.updatedAt ?? s.telemetry.startedAt
    cards.push({
      uri: buildEntityUri({ app: 'pi', entityType: 'object', kind: 'session', localId: s.id }),
      app: 'pi',
      entityType: 'object',
      kind: 'session',
      status,
      title,
      locationUri: s.cwd.startsWith('file://') || s.cwd.startsWith('ssh://') ? s.cwd : `file://${s.cwd}`,
      badges: [
        { label: s.state, tone: s.state === 'running' ? 'strong' : 'neutral' },
        ...(s.model?.modelId ? [{ label: s.model.modelId, tone: 'muted' as const }] : []),
      ],
      createdAt: new Date(startedAt).toISOString(),
      updatedAt: new Date(updatedAt).toISOString(),
    })
    if (cards.length >= limit) break
  }
  return cards
})

route('POST', '/api/entity/resolve', 'none', async ({ body }) => {
  const payload = await body<{ uris?: EntityUri[] }>()
  const uris = Array.isArray(payload.uris) ? payload.uris : []
  const { itemsDir } = statePaths()
  const cards: EntityCard[] = []
  const missing: EntityUri[] = []

  for (const rawUri of uris) {
    const parsed = tryParseEntityUri(rawUri)
    if (!parsed || parsed.app !== 'pi') {
      missing.push(rawUri)
      continue
    }
    if (parsed.entityType === 'object' && parsed.kind === 'session') {
      const s = getEntity(parsed.localId)
      if (!s) {
        missing.push(rawUri)
        continue
      }
      const status = mapStateToObjectStatus(s.state, Boolean(s.firstMessage))
      cards.push({
        uri: parsed.uri,
        app: 'pi',
        entityType: 'object',
        kind: 'session',
        status,
        title: s.title || s.firstMessage || `Pi ${s.id.slice(0, 8)}`,
        locationUri: s.cwd.startsWith('file://') || s.cwd.startsWith('ssh://') ? s.cwd : `file://${s.cwd}`,
        badges: [{ label: s.state, tone: 'neutral' }],
        createdAt: new Date(s.telemetry.startedAt).toISOString(),
        updatedAt: new Date(s.disk?.updatedAt ?? s.telemetry.startedAt).toISOString(),
      })
      continue
    }
    if (parsed.entityType === 'item' && parsed.kind === 'prompt') {
      const itemFile = join(itemsDir, `${parsed.localId}.json`)
      if (existsSync(itemFile)) {
        try {
          cards.push(JSON.parse(readFileSync(itemFile, 'utf8')) as EntityCard)
          continue
        } catch {
          // ignore
        }
      }
      missing.push(rawUri)
      continue
    }
    missing.push(rawUri)
  }

  return { cards, relations: [], missing }
})

route('POST', '/api/entity/prompt', 'none', async ({ body }) => {
  const payload = await body<Record<string, unknown>>()
  if (typeof payload.caller !== 'string' || !payload.caller) {
    throw new HomeError('缺少 caller 实体 URI', 400, 'invalid_caller')
  }
  parseEntityUri(payload.caller)
  const home = await resolveDefaultHome(payload.home ?? payload.homeId)
  const instruct = typeof payload.instruct === 'string' ? payload.instruct : ''
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : null
  const model = typeof payload.model === 'string' ? payload.model : null
  const thinkingLevel = typeof payload.thinkingLevel === 'string' ? payload.thinkingLevel : null
  const subagent = typeof payload.subagent === 'string' ? payload.subagent : null

  const task = await startSessionTask({
    agent: homes.list().find((entry) => entry.path === home)?.name ?? home,
    home,
    subagent,
    instruct,
    cwd,
    model,
    thinkingLevel,
  })

  const localId = `prm_${task.sessionId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 12)}`
  const uri = buildEntityUri({ app: 'pi', entityType: 'item', kind: 'prompt', localId })
  const now = new Date().toISOString()
  const answer = task.answer ?? ''
  const card: EntityCard = {
    uri,
    app: 'pi',
    entityType: 'item',
    kind: 'prompt',
    title: `Pi 问答: ${instruct.slice(0, 48)}`,
    badges: model ? [{ label: model, tone: 'muted' }] : undefined,
    fields: [{ key: 'sessionId', label: '会话', value: task.sessionId, format: 'mono' }],
    excerpt: { format: 'markdown', content: answer || '(无输出)' },
    createdAt: now,
    updatedAt: now,
  }
  const { itemsDir } = statePaths()
  mkdirSync(itemsDir, { recursive: true })
  writeFileSync(join(itemsDir, `${localId}.json`), `${JSON.stringify(card, null, 2)}\n`, 'utf8')

  return {
    entity: uri,
    entityType: 'item',
    data: { sessionId: task.sessionId, answer },
  }
})

route('POST', '/api/entity/spawn', 'none', async ({ body }) => {
  const payload = await body<Record<string, unknown>>()
  if (typeof payload.caller !== 'string' || !payload.caller) {
    throw new HomeError('缺少 caller 实体 URI', 400, 'invalid_caller')
  }
  parseEntityUri(payload.caller)
  const home = await resolveDefaultHome(payload.home ?? payload.homeId)
  const rawCwd = typeof payload.cwd === 'string' && payload.cwd.trim() ? payload.cwd.trim() : process.cwd()
  const resolved = resolvePiCwdUri(rawCwd)
  const cwd = resolved.kind === 'ssh' ? resolved.locationUri : resolved.cwd
  const sessionId = randomUUID()
  const model = typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : null
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : null
  const initialPrompt =
    typeof payload.initialPrompt === 'string' && payload.initialPrompt.trim()
      ? payload.initialPrompt.trim()
      : null

  markWebOriginated(sessionId)
  syncRuntime({
    sessionId,
    instanceId: tuiInstanceIdOf(sessionId),
    homePath: home,
    kind: 'chat',
    filePath: null,
    cwd,
    title,
    firstMessage: initialPrompt,
    toState: 'ready',
    ...(model ? { model: { provider: '', modelId: model, thinkingLevel: '' } } : {}),
  })
  const uri = buildEntityUri({ app: 'pi', entityType: 'object', kind: 'session', localId: sessionId })
  return { entity: uri, entityType: 'object', data: { sessionId } }
})
