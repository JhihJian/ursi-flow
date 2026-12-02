import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { HomeError } from '../shared/pi-home.ts'
import { loadSdk } from '../shared/sdk.ts'

const TIMEOUT_MS = 20_000
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e))

function readJsonObj(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null
  try { const p = JSON.parse(readFileSync(path, 'utf8')); return isRecord(p) ? p : null } catch { return null }
}

function authEntryOf(home: string, provider: string): Record<string, unknown> | null {
  const entry = readJsonObj(join(home, 'auth.json'))?.[provider]
  return isRecord(entry) ? entry : null
}

export interface ProbeResult { ok: boolean; error?: string; latencyMs?: number; status?: number; responseText?: string }

export async function testProviderModel(
  home: string, providerName: string, provider: Record<string, unknown>, model: Record<string, unknown>,
): Promise<ProbeResult> {
  const modelId = typeof model.id === 'string' ? model.id.trim() : ''
  if (!modelId) throw new HomeError('model.id 必填', 400, 'invalid_request')
  const authEntry = authEntryOf(home, providerName)
  if (typeof authEntry?.key === 'string' && authEntry.key.startsWith('!')) {
    return { ok: false, error: `${providerName} 的凭据是 !command 形式，管理台不执行命令取密钥` }
  }
  const sdk = await loadSdk()
  const tempDir = mkdtempSync(join(tmpdir(), 'pi-manager-model-test-'))
  const modelsPath = join(tempDir, 'models.json')
  writeFileSync(modelsPath, JSON.stringify({ providers: { [providerName]: { ...provider, models: [{ ...model, id: modelId }] } } }, null, 2), 'utf8')
  try {
    const runtime = await sdk.ModelRuntime.create({ modelsPath, authPath: join(home, 'auth.json'), refreshOnCreate: true })
    if (runtime.getError()) return { ok: false, error: runtime.getError()! }
    const resolved = runtime.getModel(providerName, modelId)
    if (!resolved) return { ok: false, error: `Model not found: ${providerName}/${modelId}` }
    if (!runtime.getProviderAuthStatus(providerName).configured) {
      return { ok: false, error: `没有找到 ${providerName} 的可用凭据（auth.json 或条目里的 apiKey）` }
    }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS)
    let status: number | undefined
    const startedAt = Date.now()
    try {
      const msg = await runtime.completeSimple(
        resolved,
        { messages: [{ role: 'user', content: 'Reply with OK only.', timestamp: Date.now() }] },
        { sessionId: randomUUID(), maxTokens: 16, timeoutMs: TIMEOUT_MS, maxRetries: 0, cacheRetention: 'none', signal: controller.signal, onResponse: (r: { status: number }) => { status = r.status } },
      )
      const latencyMs = Date.now() - startedAt
      if (msg.stopReason === 'error' || msg.stopReason === 'aborted') {
        return { ok: false, error: msg.errorMessage ?? (controller.signal.aborted ? '测试超时' : '模型返回错误'), latencyMs, status }
      }
      const responseText = msg.content.map((b) => (b.type === 'text' ? b.text : '')).join('').slice(0, 300)
      return { ok: true, latencyMs, status, responseText }
    } finally { clearTimeout(timeout) }
  } finally { rmSync(tempDir, { recursive: true, force: true }) }
}

export interface DiscoveredModel {
  id: string; name?: string; reasoning?: true; thinkingLevelMap?: Partial<Record<string, string | null>>
  input?: string[]; contextWindow?: number; maxTokens?: number
}

const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
const CTX_FIELDS = ['context_length', 'contextLength', 'context_window', 'contextWindow', 'max_model_len', 'max_input_tokens', 'inputTokenLimit']
const MAX_FIELDS = ['max_output_tokens', 'maxOutputTokens', 'max_completion_tokens', 'outputTokenLimit']
const REASONING_FIELDS = ['supports_reasoning', 'supportsReasoning', 'reasoning', 'thinking']
const EFFORT_FIELDS = ['supported_efforts', 'supportedEfforts', 'reasoning_levels']
const cleanStr = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function firstPosInt(v: Record<string, unknown>, fields: readonly string[]): number | undefined {
  for (const f of fields) {
    const n = typeof v[f] === 'string' && /^\d+$/.test((v[f] as string).trim()) ? Number(v[f]) : v[f]
    if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) return n
  }
  return undefined
}

function inputFromValue(v: Record<string, unknown>): string[] | undefined {
  const list = isRecord(v.modalities) && Array.isArray(v.modalities.input) ? v.modalities.input : Array.isArray(v.input) ? v.input : undefined
  if (!list) return undefined
  const out = [...new Set(list.filter((e): e is string => typeof e === 'string').map((e) => e.trim().toLowerCase()).filter((e) => e === 'text' || e === 'image'))]
  return out.length ? out : undefined
}

function thinkingMapOf(v: Record<string, unknown>): DiscoveredModel['thinkingLevelMap'] {
  const list = EFFORT_FIELDS.map((f) => v[f]).find(Array.isArray)
  if (!list) return undefined
  const adv = new Set(list.filter((e): e is string => typeof e === 'string'))
  if (!EFFORT_LEVELS.some((l) => adv.has(l))) return undefined
  const map: NonNullable<DiscoveredModel['thinkingLevelMap']> = {}
  for (const l of EFFORT_LEVELS) {
    if (!adv.has(l)) map[l] = null
    else if (l === 'xhigh' || l === 'max') map[l] = l
  }
  return map
}

function modelFromValue(v: unknown): DiscoveredModel | null {
  if (typeof v === 'string') return v.trim() ? { id: v.trim() } : null
  if (!isRecord(v)) return null
  const rawId = cleanStr(v.id) ?? cleanStr(v.model) ?? cleanStr(v.name)
  const id = rawId?.startsWith('models/') ? rawId.slice('models/'.length) : rawId
  if (!id) return null
  const name = cleanStr(v.display_name) ?? cleanStr(v.displayName) ?? (cleanStr(v.id) || cleanStr(v.model) ? cleanStr(v.name) : undefined)
  const reasoning = REASONING_FIELDS.some((f) => v[f] === true)
  const thinkingLevelMap = reasoning ? thinkingMapOf(v) : undefined
  const input = inputFromValue(v), contextWindow = firstPosInt(v, CTX_FIELDS), maxTokens = firstPosInt(v, MAX_FIELDS)
  return {
    id,
    ...(name && name !== id ? { name } : {}),
    ...(reasoning ? { reasoning: true as const } : {}),
    ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
    ...(input ? { input } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(maxTokens ? { maxTokens } : {}),
  }
}

export function parseDiscoveredModels(value: unknown): DiscoveredModel[] {
  const list = Array.isArray(value)
    ? value
    : isRecord(value)
      ? (['data', 'models', 'results', 'items'].map((k) => value[k]).find((c) => Array.isArray(c) || isRecord(c)) ?? [])
      : []
  const items = Array.isArray(list) ? list : isRecord(list) ? Object.values(list) : []
  const seen = new Set<string>(), models: DiscoveredModel[] = []
  for (const item of items) {
    const m = modelFromValue(item)
    if (m && !seen.has(m.id)) { seen.add(m.id); models.push(m) }
  }
  return models.sort((a, b) => (a.name ?? a.id).localeCompare(b.name ?? b.id, undefined, { numeric: true, sensitivity: 'base' }))
}

export function buildModelsListUrl(baseUrl: string, api: string): URL {
  const url = new URL(baseUrl.trim())
  const trimmed = url.pathname.replace(/\/+$/, '')
  if (!/\/models$/i.test(trimmed)) {
    let path = trimmed
    if (api === 'anthropic-messages' && !/\/v\d+(?:beta)?$/i.test(path)) path += '/v1'
    if (api === 'google-generative-ai' && !/\/v\d+(?:(?:alpha|beta)\d*)?$/i.test(path)) path += '/v1beta'
    url.pathname = `${path}/models`.replace(/\/+/g, '/')
  }
  return url
}

function authKeyOf(home: string, provider: string): string | undefined {
  const e = authEntryOf(home, provider)
  if (!e || (e.type !== undefined && e.type !== 'api_key')) return undefined
  return typeof e.key === 'string' && e.key && !e.key.startsWith('!') ? e.key : undefined
}

export interface DiscoveryResult { models: DiscoveredModel[]; endpoint: string }

export async function discoverProviderModels(
  home: string, providerName: string, provider: Record<string, unknown>,
): Promise<DiscoveryResult> {
  const baseUrl = typeof provider.baseUrl === 'string' ? provider.baseUrl.trim() : ''
  if (!baseUrl) throw new HomeError('Base URL 必填', 400, 'invalid_request')
  const api = typeof provider.api === 'string' && provider.api ? provider.api : 'openai-completions'
  const entryKey = typeof provider.apiKey === 'string' && provider.apiKey && !provider.apiKey.startsWith('•••') ? provider.apiKey : undefined
  const storedProviders = readJsonObj(join(home, 'models.json'))?.providers
  const stored = isRecord(storedProviders) && isRecord(storedProviders[providerName]) ? storedProviders[providerName] as Record<string, unknown> : null
  const sameTarget = baseUrl.replace(/\/+$/, '') === (typeof stored?.baseUrl === 'string' ? stored.baseUrl.trim().replace(/\/+$/, '') : '')
  const apiKey = entryKey ?? (sameTarget ? authKeyOf(home, providerName) : undefined)

  let endpoint: URL
  try { endpoint = buildModelsListUrl(baseUrl, api) } catch { throw new HomeError('Base URL 不合法', 400, 'invalid_request') }

  const headers: Record<string, string> = { Accept: 'application/json' }
  if (isRecord(provider.headers)) {
    for (const [k, v] of Object.entries(provider.headers)) if (typeof v === 'string' && !v.includes('•••')) headers[k] = v
  }
  if (apiKey) {
    if (api === 'anthropic-messages') { headers['x-api-key'] ??= apiKey; headers['anthropic-version'] ??= '2023-06-01' }
    else if (api === 'google-generative-ai') headers['x-goog-api-key'] ??= apiKey
    else headers.authorization ??= `Bearer ${apiKey}`
  }

  let res: Response
  try { res = await fetch(endpoint, { cache: 'no-store', headers, signal: AbortSignal.timeout(TIMEOUT_MS) }) }
  catch (e) { throw new HomeError(`请求上游模型列表失败：${errorMessage(e)}`, 502, 'discovery_failed') }
  const text = await res.text()
  if (!res.ok) throw new HomeError(`上游返回 HTTP ${res.status}：${text.slice(0, 300) || '（空响应）'}`, 502, 'discovery_failed')
  let payload: unknown
  try { payload = JSON.parse(text) } catch { throw new HomeError('上游模型列表不是合法 JSON', 502, 'discovery_failed') }
  const models = parseDiscoveredModels(payload)
  if (models.length === 0) throw new HomeError('上游响应里没有模型', 502, 'discovery_failed')
  return { models, endpoint: endpoint.toString() }
}
