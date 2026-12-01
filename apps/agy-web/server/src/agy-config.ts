import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { AGY_BIN, AGY_HOME } from './config.ts'

const execFileAsync = promisify(execFile)

export type AgyEffortLevel = 'low' | 'medium' | 'high' | 'xhigh' | 'max'
export type AgyModeId = '' | 'auto' | 'accept-edits' | 'plan'

export interface AgyModelOption {
  id: string
  label: string
  /** 若模型 ID 自带思考力度后缀（如 -medium / -high），记录该后缀；否则为 null。 */
  effortSuffix: AgyEffortLevel | null
}

export interface AgyModeOption {
  id: AgyModeId
  label: string
}

export interface AgySettingsSnapshot {
  model: string | null
  toolPermission: string | null
  mode: string | null
  colorScheme: string | null
}

export interface AgyCliConfig {
  defaultCwd: string
  settings: AgySettingsSnapshot
  models: AgyModelOption[]
  modes: AgyModeOption[]
  efforts: Array<'' | AgyEffortLevel>
  defaults: {
    model: string | null
    mode: AgyModeId
    effort: '' | AgyEffortLevel
  }
}

export const AGY_MODES: AgyModeOption[] = [
  { id: '', label: '默认 (跟随配置)' },
  { id: 'auto', label: 'auto (自动执行)' },
  { id: 'accept-edits', label: 'accept-edits (自动接受编辑)' },
  { id: 'plan', label: 'plan (仅规划)' },
]

export const AGY_EFFORTS: Array<'' | AgyEffortLevel> = [
  '',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]

const VALID_MODES = new Set<string>(['auto', 'accept-edits', 'plan'])
const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/
const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g

/** 解析 `agy models` 命令的标准输出，提取模型 ID、展示名与内嵌思考力度后缀。 */
export function parseAgyModelsOutput(raw: string): AgyModelOption[] {
  const models: AgyModelOption[] = []
  const seen = new Set<string>()

  for (const rawLine of raw.split('\n')) {
    const cleaned = rawLine
      .replace(ANSI_RE, '')
      .split('\r')
      .pop()
      ?.trim()
    if (!cleaned) continue

    const match = cleaned.match(/^([a-zA-Z0-9._-]+)(?:\t|\s{2,})(.+)$/)
    if (!match) continue

    const id = match[1].trim()
    const label = match[2].trim()
    if (!id || !label || seen.has(id)) continue
    seen.add(id)

    const suffixMatch = id.match(EFFORT_SUFFIX_RE)
    models.push({
      id,
      label,
      effortSuffix: suffixMatch ? (suffixMatch[1] as AgyEffortLevel) : null,
    })
  }

  return models
}

/** 从 `AGY_HOME/settings.json` 读取用户本地 Agy CLI 配置。 */
export function readAgySettings(agyHome = AGY_HOME): AgySettingsSnapshot {
  try {
    const raw = readFileSync(join(agyHome, 'settings.json'), 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    return {
      model: typeof parsed.model === 'string' && parsed.model.trim() ? parsed.model.trim() : null,
      toolPermission:
        typeof parsed.toolPermission === 'string' && parsed.toolPermission.trim()
          ? parsed.toolPermission.trim()
          : null,
      mode: typeof parsed.mode === 'string' && parsed.mode.trim() ? parsed.mode.trim() : null,
      colorScheme:
        typeof parsed.colorScheme === 'string' && parsed.colorScheme.trim()
          ? parsed.colorScheme.trim()
          : null,
    }
  } catch {
    return {
      model: null,
      toolPermission: null,
      mode: null,
      colorScheme: null,
    }
  }
}

const MODELS_CACHE_TTL_MS = 5 * 60_000
let cachedModels: { bin: string; models: AgyModelOption[]; fetchedAt: number } | null = null
let inflightFetch: Promise<AgyModelOption[]> | null = null

async function fetchAgyModels(agyBin = AGY_BIN, refresh = false): Promise<AgyModelOption[]> {
  const now = Date.now()
  if (
    !refresh &&
    cachedModels &&
    cachedModels.bin === agyBin &&
    now - cachedModels.fetchedAt < MODELS_CACHE_TTL_MS
  ) {
    return cachedModels.models
  }
  if (inflightFetch) return inflightFetch

  inflightFetch = execFileAsync(agyBin, ['models'], {
    timeout: 30_000,
    maxBuffer: 1024 * 1024,
  })
    .then(({ stdout }) => {
      const models = parseAgyModelsOutput(stdout)
      if (models.length > 0) {
        cachedModels = { bin: agyBin, models, fetchedAt: Date.now() }
      }
      return models
    })
    .catch(() => cachedModels?.models ?? [])
    .finally(() => {
      inflightFetch = null
    })

  return inflightFetch
}

function resolveDefaultModelId(
  configuredModel: string | null,
  models: AgyModelOption[],
): string | null {
  if (configuredModel) {
    const exact = models.find((m) => m.id === configuredModel || m.label === configuredModel)
    if (exact) return exact.id

    const lower = configuredModel.toLowerCase()
    const ci = models.find(
      (m) => m.id.toLowerCase() === lower || m.label.toLowerCase() === lower,
    )
    if (ci) return ci.id
  }
  return models[0]?.id ?? null
}

function resolveDefaultMode(settings: AgySettingsSnapshot): AgyModeId {
  if (settings.mode && VALID_MODES.has(settings.mode)) {
    return settings.mode as AgyModeId
  }
  if (settings.toolPermission === 'always-proceed') {
    return 'auto'
  }
  return ''
}

/** 读取 Agy CLI 实时配置（settings.json + `agy models` 模型列表 + 合法模式/力度选项）。 */
export async function getAgyCliConfig(options?: {
  agyHome?: string
  agyBin?: string
  refresh?: boolean
  listModels?: () => Promise<string>
}): Promise<AgyCliConfig> {
  const settings = readAgySettings(options?.agyHome ?? AGY_HOME)
  const models = options?.listModels
    ? parseAgyModelsOutput(await options.listModels().catch(() => ''))
    : await fetchAgyModels(options?.agyBin ?? AGY_BIN, options?.refresh === true)

  return {
    defaultCwd: process.cwd(),
    settings,
    models,
    modes: AGY_MODES,
    efforts: AGY_EFFORTS,
    defaults: {
      model: resolveDefaultModelId(settings.model, models),
      mode: resolveDefaultMode(settings),
      effort: '',
    },
  }
}
