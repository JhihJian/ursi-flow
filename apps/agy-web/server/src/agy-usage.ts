import { homedir } from 'node:os'
import { AGY_BIN } from './config.ts'
import { getResourceEngine } from './remote.ts'

/**
 * Antigravity 额度查询。
 *
 * 不直接调用 Google 的额度接口：只有 `agy` 自己能用系统钥匙串里的 Google 凭据访问
 * `daily-cloudcode-pa`，所以把 CLI 当作鉴权通道，用 print 模式执行 `/usage` 并解析它打印的
 * JSON 信封。实测 agy 1.5.20 输出形如：
 *
 *   {"conversation_id":"","status":"SUCCESS","num_turns":0,"usage":{...全 0},
 *    "command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[
 *      {"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly",
 *       "remaining_fraction":0.905,"reset_time":"2026-12-07T10:50:49Z"}]}]}}}
 */

export type AgyUsageFailureKind =
  /** 未登录，或 agy 弹出了浏览器登录页。 */
  | 'missing-credentials'
  /** 已登录但账号没有 Antigravity 额度。 */
  | 'no-subscription'
  | 'rate-limited'
  | 'server'
  /** agy 未安装、版本过低或 `/usage` 被当成普通 prompt 执行。 */
  | 'cli-unavailable'
  /** CLI 正常响应但给不出可用额度。 */
  | 'usage-unavailable'
  | 'parse'

export interface AgyUsageBucket {
  /** 分组名，例如 `Gemini Models`。 */
  group: string
  /** 窗口类型，`weekly` 或 `5h`；agy 给出未知窗口时原样保留。 */
  window: string
  /** 已用百分比，0 到 100 的整数。 */
  usedPercent: number
  /** 窗口重置时间戳（毫秒），从未使用过的桶为 null。 */
  resetsAt: number | null
}

export interface AgyUsage {
  status: 'ok' | 'unavailable' | 'error'
  /** 所有可用额度桶，按分组与窗口列出。 */
  buckets: AgyUsageBucket[]
  /** 周窗口与 5 小时窗口里消耗最多的那个桶，代表最受限的额度。 */
  weekly: AgyUsageBucket | null
  session: AgyUsageBucket | null
  updatedAt: number
  error: string | null
  kind: AgyUsageFailureKind | null
  /** 在此时间戳之前不自动重试，例如 agy 每次读取都会弹浏览器登录时。 */
  retryAtMs: number | null
}

export const AGY_USAGE_MIN_VERSION = '1.1.11'
const VERSION_TIMEOUT_MS = 5_000
const USAGE_TIMEOUT_MS = 30_000
const MAX_OUTPUT_BYTES = 512 * 1024
const CACHE_TTL_MS = 5 * 60_000
const WEEKLY_WINDOW_MINUTES = 10_080
const SESSION_WINDOW_MINUTES = 300

// agy 1.1.11 之前的版本在 print 模式下会把 `/usage` 当成普通提示发给模型并消耗额度。
const USAGE_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '20s']
// 禁止自动更新，避免额度探测触发 CLI 自更新或 Windows 上抢焦点。
const PROBE_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }

export type RunResult = { stdout: string; stderr: string; exitCode: number }
export type RunCommand = (args: string[], timeoutMs: number) => Promise<RunResult>

export interface ReadAgyUsageOptions {
  agyBin?: string
  /** 测试注入点：替换真实 `agy` 子进程。 */
  runCommand?: RunCommand
  now?: () => number
}

const SIGNED_OUT_PHRASES = [
  'not logged into antigravity',
  'not logged in',
  'not signed in',
  'not authenticated',
  'not-authenticated',
  'unauthenticated',
  'run agy login',
  'please sign in',
  'please log in',
  'sign in to antigravity',
  'no credentials',
  'authentication required',
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

// agy 对从未使用的桶给出 1970-01-01T00:00:00Z，表示没有重置时间。
const NO_RESET_BEFORE_MS = 1_000_000_000_000

function parseResetTime(value: unknown): number | null {
  const text = readString(value)
  if (!text) return null
  const parsed = Date.parse(text)
  if (!Number.isFinite(parsed) || parsed < NO_RESET_BEFORE_MS) return null
  return parsed
}

/** 从 stdout 里找出第一条满足条件的 JSON 信封，允许前后夹杂 CLI 日志。 */
function findEnvelope<T>(stdout: string, read: (value: Record<string, unknown>) => T | null): T | null {
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{')) continue
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!isRecord(parsed)) continue
      const found = read(parsed)
      if (found !== null) return found
    } catch {
      // 不是 JSON，跳过
    }
  }
  return null
}

export function parseAgyUsageStdout(stdout: string): AgyUsageBucket[] | null {
  return findEnvelope(stdout, (value) => {
    if (readString(value.status) !== 'SUCCESS') return null
    const command = value.command
    if (!isRecord(command) || readString(command.name) !== 'usage') return null
    const data = command.data
    if (!isRecord(data) || !Array.isArray(data.groups)) return null
    const buckets: AgyUsageBucket[] = []
    for (const group of data.groups) {
      const groupName = isRecord(group) ? readString(group.name) : null
      if (!groupName || !isRecord(group) || !Array.isArray(group.buckets)) continue
      for (const bucket of group.buckets) {
        if (!isRecord(bucket) || bucket.disabled === true) continue
        const fraction = bucket.remaining_fraction
        if (!readString(bucket.id) || typeof fraction !== 'number' || !Number.isFinite(fraction)) {
          continue
        }
        const usedPercent = Math.min(100, Math.max(0, Math.round((1 - fraction) * 100)))
        buckets.push({
          group: groupName,
          window: readString(bucket.window) ?? '',
          usedPercent,
          resetsAt: parseResetTime(bucket.reset_time),
        })
      }
    }
    // groups 非空却一个桶都没解析出来，说明信封结构变了，按解析失败处理。
    return data.groups.length > 0 && buckets.length === 0 ? null : buckets
  })
}

/** `/usage` 被当成 billed prompt 执行的证据：有模型回合或产生了会话。 */
export function stdoutRanModelTurn(stdout: string): boolean {
  return (
    findEnvelope(stdout, (value) => {
      const turns = value.num_turns
      if (typeof turns === 'number' && turns > 0) return true
      return readString(value.conversation_id) !== null ? true : null
    }) !== null
  )
}

function classifyStructuredError(value: Record<string, unknown>): {
  kind: AgyUsageFailureKind
  signedOut: boolean
} | null {
  const status = typeof value.status === 'string' ? value.status.toUpperCase() : ''
  const code = typeof value.error_code === 'number' ? value.error_code : null
  if (status === 'UNAUTHENTICATED' || code === 401) {
    return { kind: 'missing-credentials', signedOut: true }
  }
  if (status === 'PERMISSION_DENIED' || code === 403) {
    return { kind: 'no-subscription', signedOut: false }
  }
  if (status === 'RESOURCE_EXHAUSTED' || code === 429) {
    return { kind: 'rate-limited', signedOut: false }
  }
  if (code !== null && code >= 500 && code < 600) {
    return { kind: 'server', signedOut: false }
  }
  return null
}

/** 结构化错误优先于文本匹配；返回 null 表示无法判断原因。 */
export function classifyAgyUsageFailure(output: string): {
  kind: AgyUsageFailureKind
  signedOut: boolean
} | null {
  for (const line of output.split('\n')) {
    const index = line.indexOf('AGY_ERROR:')
    if (index === -1) continue
    const payload = line.slice(index + 'AGY_ERROR:'.length).trim()
    if (!payload.startsWith('{')) continue
    try {
      const value: unknown = JSON.parse(payload)
      if (isRecord(value)) {
        const classified = classifyStructuredError(value)
        if (classified) return classified
      }
    } catch {
      // 不是 JSON，继续找下一行
    }
  }
  const lowered = output.toLowerCase()
  if (SIGNED_OUT_PHRASES.some((phrase) => lowered.includes(phrase))) {
    return { kind: 'missing-credentials', signedOut: true }
  }
  return null
}

// agy 打开浏览器登录页后会在 stderr 打印这一行，然后阻塞等待最多 60 秒。
export function stderrShowsInteractiveSignIn(stderr: string): boolean {
  return stderr.includes('Authentication required. Please visit the URL')
}

function compareVersions(left: string, right: string): number {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

export function parseAgyVersion(stdout: string): string | null {
  const match = stdout.trim().match(/(\d+\.\d+\.\d+)/)
  return match ? match[1] : null
}

const AGY_ERROR_PREFIX = 'AGY_ERROR:'
const EMAIL_PATTERN = /(^|[\s@])[^\s@]+@[^\s@]+\.[^\s@]+/g
const TOKEN_LIKE_PATTERN = /[\w-]{32,}/g
const ERROR_MAX_LENGTH = 160

/** 提取 agy 自己的错误文本，脱敏并截断成一行，适合直接展示给用户。 */
function formatAgyError(stdout: string): string | null {
  const text = findEnvelope(stdout, (value) =>
    readString(value.status) === 'ERROR' ? readString(value.error) : null,
  )
  const line = (text ?? '')
    .replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '')
    .replace(EMAIL_PATTERN, '$1[email]')
    .replace(TOKEN_LIKE_PATTERN, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
  if (!line) return null
  const chars = Array.from(line)
  return chars.length <= ERROR_MAX_LENGTH ? line : `${chars.slice(0, ERROR_MAX_LENGTH - 1).join('').trimEnd()}…`
}

function mostConstrained(buckets: AgyUsageBucket[], windows: string[]): AgyUsageBucket | null {
  const candidates = buckets.filter((bucket) => windows.includes(bucket.window))
  if (candidates.length === 0) return null
  return candidates.reduce((worst, bucket) => (bucket.usedPercent > worst.usedPercent ? bucket : worst))
}

function build(
  status: AgyUsage['status'],
  buckets: AgyUsageBucket[],
  error: string | null,
  kind: AgyUsageFailureKind | null,
  now: number,
  retryAtMs: number | null = null,
): AgyUsage {
  return {
    status,
    buckets,
    weekly: status === 'ok' ? mostConstrained(buckets, ['weekly']) : null,
    session: status === 'ok' ? mostConstrained(buckets, ['5h']) : null,
    updatedAt: now,
    error,
    kind,
    retryAtMs,
  }
}

const defaultRunCommand =
  (agyBin: string): RunCommand =>
  (args, timeoutMs) =>
    new Promise<RunResult>((resolve, reject) => {
      const outChunks: Buffer[] = []
      const errChunks: Buffer[] = []
      let outBytes = 0
      let errBytes = 0
      let settled = false

      void getResourceEngine()
        .spawn(
          `file://${homedir()}`,
          { command: agyBin, args, env: PROBE_ENV, timeoutMs },
          (ev) => {
            if (settled) return
            if (ev.kind === 'stdout' && ev.data) {
              if (outBytes < MAX_OUTPUT_BYTES) {
                outChunks.push(ev.data.subarray(0, MAX_OUTPUT_BYTES - outBytes))
                outBytes += ev.data.length
              }
            } else if (ev.kind === 'stderr' && ev.data) {
              if (errBytes < MAX_OUTPUT_BYTES) {
                errChunks.push(ev.data.subarray(0, MAX_OUTPUT_BYTES - errBytes))
                errBytes += ev.data.length
              }
            } else if (ev.kind === 'error') {
              settled = true
              reject(new Error(ev.error ?? 'spawn error'))
            } else if (ev.kind === 'exit') {
              settled = true
              if (ev.timedOut) {
                reject(new Error(`agy ${args.join(' ')} timed out after ${timeoutMs}ms`))
                return
              }
              resolve({
                stdout: Buffer.concat(outChunks).toString('utf8'),
                stderr: Buffer.concat(errChunks).toString('utf8'),
                exitCode: ev.exitCode ?? 1,
              })
            }
          },
        )
        .catch((err) => {
          if (!settled) {
            settled = true
            reject(err)
          }
        })
    })

/** 进程级拉黑：`/usage` 被当成 prompt 会消耗额度，同一进程内不再自动重试。 */
const blockedBins = new Set<string>()

function unavailable(
  message: string,
  kind: AgyUsageFailureKind,
  now: number,
  retryAtMs: number | null = null,
): AgyUsage {
  return build('unavailable', [], message, kind, now, retryAtMs)
}

function failed(message: string, kind: AgyUsageFailureKind, now: number): AgyUsage {
  return build('error', [], message, kind, now)
}

/** 读取一次额度。成功与失败都返回 `AgyUsage`，只有子进程无法启动时才抛错。 */
export async function readAgyUsage(options: ReadAgyUsageOptions = {}): Promise<AgyUsage> {
  const agyBin = options.agyBin ?? AGY_BIN
  const run = options.runCommand ?? defaultRunCommand(agyBin)
  const now = (options.now ?? Date.now)()

  if (blockedBins.has(agyBin)) {
    return unavailable(
      `当前版本的 agy 会把 /usage 当成普通提示执行，为避免消耗额度已停止自动查询，请升级 agy 后重启服务`,
      'cli-unavailable',
      now,
    )
  }

  let version: string | null = null
  try {
    const versionRun = await run(['--version'], VERSION_TIMEOUT_MS)
    if (versionRun.exitCode === 0) version = parseAgyVersion(versionRun.stdout)
  } catch {
    // 版本读不到按版本过低处理，下方统一给出提示
  }
  if (!version || compareVersions(version, AGY_USAGE_MIN_VERSION) < 0) {
    return unavailable(
      version
        ? `额度查询需要 agy ${AGY_USAGE_MIN_VERSION} 或更高版本，当前为 ${version}`
        : `无法读取 agy 版本，请确认已安装 agy ${AGY_USAGE_MIN_VERSION} 或更高版本`,
      'cli-unavailable',
      now,
    )
  }

  let result: RunResult
  try {
    result = await run(USAGE_ARGS, USAGE_TIMEOUT_MS)
  } catch (error) {
    return failed(`agy 未能启动：${error instanceof Error ? error.message : String(error)}`, 'cli-unavailable', now)
  }
  const stdout = result.stdout ?? ''
  const stderr = result.stderr ?? ''

  const buckets = parseAgyUsageStdout(stdout)

  // 已完成的浏览器登录仍能产出读数，只有读取失败且弹了登录页才暂停后续自动查询。
  if (!buckets && result.exitCode !== 0 && stderrShowsInteractiveSignIn(stderr)) {
    return unavailable('未登录，请在终端执行 agy 完成登录后刷新额度', 'missing-credentials', now, Number.MAX_SAFE_INTEGER)
  }
  // 先确认没有有效读数再做回合检测，避免正常的额度回复被误判为拉黑。
  if (!buckets && stdoutRanModelTurn(stdout)) {
    blockedBins.add(agyBin)
    return unavailable(
      `当前版本的 agy 会把 /usage 当成普通提示执行，为避免消耗额度已停止自动查询，请升级 agy 后重启服务`,
      'cli-unavailable',
      now,
    )
  }
  if (buckets) {
    if (buckets.length === 0) {
      return unavailable('agy 没有报告任何额度，请确认当前账号已开通 Antigravity', 'usage-unavailable', now)
    }
    return build('ok', buckets, null, null, now)
  }

  const failure = classifyAgyUsageFailure(`${stdout}\n${stderr}`)
  if (failure?.signedOut) {
    return unavailable('未登录，请在终端执行 agy 完成登录后刷新额度', failure.kind, now)
  }
  const agyError = formatAgyError(stdout)
  if (agyError) return failed(`agy 报告错误：${agyError}`, failure?.kind ?? 'parse', now)
  const exitDetail = result.exitCode === 0 ? '' : `（退出码 ${result.exitCode}）`
  return failed(failure ? `额度查询失败${exitDetail}` : `agy 未返回额度信息${exitDetail}`, failure?.kind ?? 'parse', now)
}

let cached: { agyBin: string; value: AgyUsage; fetchedAt: number } | null = null
let inflight: Promise<AgyUsage> | null = null

/**
 * 带缓存的额度读取。5 分钟内复用上次结果，并发请求合并为一次子进程；
 * 上次结果带 `retryAtMs` 且未到期时，自动查询直接返回缓存，`force` 可越过。
 */
export async function getAgyUsage(options: ReadAgyUsageOptions & { force?: boolean } = {}): Promise<AgyUsage> {
  const agyBin = options.agyBin ?? AGY_BIN
  const now = (options.now ?? Date.now)()
  const current = cached
  if (current !== null && current.agyBin === agyBin && !options.force) {
    if (now - current.fetchedAt < CACHE_TTL_MS) return current.value
    const retryAt = current.value.retryAtMs
    if (retryAt !== null && retryAt > now) return current.value
  }
  if (inflight) return inflight

  inflight = readAgyUsage(options)
    .then((value) => {
      cached = { agyBin, value, fetchedAt: (options.now ?? Date.now)() }
      return value
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}
