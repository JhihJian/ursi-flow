import http from 'node:http'
import { promises as fs, readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parse, type Location, type Scheme } from '@ursi/location'
import { keyOf } from '@ursi/location/keys'
import {
  createResourceProvider,
  loadWorkspaceConfig,
  parseWorkspaceSeed,
  ProviderError,
  workspaceChildUri,
  type WorkspaceProvider,
} from './resource-provider.ts'
import {
  createDeviceStore,
  commandSshArgs,
  DEVICE_NAME_RULE,
  discoverSshHosts,
  isValidDevice,
  probeConnection,
  validateSshCommand,
  type Device,
  type DevicePatch,
} from './devices.ts'
import type { GitClient, GitDiffScope } from '@ursi/git'
import type { ApiError, DirListingDto, WorkspaceConfig, WorkspaceInfo } from './types.ts'

/** 内存中的 workspace 记录：配置 + 探活结果 + 规范位置（用于重复检测）。 */
interface WorkspaceRecord extends WorkspaceConfig {
  ready?: boolean
  error?: string
  /** root 规范化后的位置（本机经过 realpath）；root 不可达时为 null。 */
  realRoot: Location | null
  /** 仅驻留内存的跟随目录，不写入 workspaces.json。 */
  ephemeral?: boolean
}

export interface ServerOptions {
  /** 运行时状态文件路径；不传则不持久化（测试默认）。 */
  stateFile?: string
  /** 设备注册库路径；不传则用 `:memory:`（测试默认）。 */
  devicesDb?: string
}

/** 设备库默认位置：与状态文件同目录（XDG_STATE_HOME 优先，回退 ~/.local/state）。 */
function defaultDevicesDb(): string {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  return path.join(base, 'fs-web', 'devices.db')
}

/** 状态文件默认位置：XDG_STATE_HOME 优先，回退 ~/.local/state。 */
function defaultStateFile(): string {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  return path.join(base, 'fs-web', 'workspaces.json')
}

/**
 * 对 root 做一次探活并取规范位置（本机 realpath，远程 realpath 经 ssh）；不阻塞启动，
 * 未就绪的 workspace 保留错误信息。
 */
async function probeWorkspace(
  config: WorkspaceConfig,
  providers: Record<Scheme, WorkspaceProvider>,
): Promise<WorkspaceRecord> {
  try {
    const realRoot = await providers[config.provider].realize(config.root)
    return { ...config, realRoot }
  } catch (error) {
    return {
      ...config,
      realRoot: null,
      ready: false,
      error: `root 不可达：${error instanceof Error ? error.message : String(error)}`,
    }
  }
}

/** 落盘快照只保留契约字段，不写内存探活产物。 */
function cleanConfig(record: WorkspaceRecord): WorkspaceConfig {
  return {
    id: record.id,
    label: record.label ?? record.id,
    description: record.description,
    provider: record.provider,
    root: record.root,
  }
}

/** 跨重启稳定的 id：root 规范位置 URI 的 sha256 前 16 个 hex 字符（64 位）。 */
function workspaceIdOf(realRoot: Location): Promise<string> {
  return keyOf(realRoot)
}

function labelFromRoot(realRoot: Location): string {
  // 设备根目录没有名字，用设备名当标签。
  return realRoot.path === '/' ? (realRoot.device ?? '本机') : realRoot.path.slice(realRoot.path.lastIndexOf('/') + 1)
}

export async function createServer(
  seedConfigs: readonly WorkspaceConfig[],
  options: ServerOptions = {},
): Promise<http.Server> {
  let seeds = seedConfigs.map((config) => parseWorkspaceSeed(config, 'createServer(seedConfigs)'))
  const stateFile = options.stateFile
  const store = createDeviceStore(options.devicesDb ?? ':memory:')
  const workspaces = new Map<string, WorkspaceRecord>()
  // 统一资源引擎：本机（file）与远程（ssh）共用同一抽象接口；ssh 参数来自设备注册表。
  const resourceProvider = createResourceProvider({
    fetchSshArgs: async (device) => {
      const record = store.get(device)
      if (!record) throw new ProviderError('device_not_found', 404, `没有名为 ${device} 的设备`)
      return commandSshArgs(record.command)
    },
  })
  const providers: Record<Scheme, WorkspaceProvider> = {
    file: resourceProvider,
    ssh: resourceProvider,
  }

  function providerOf(workspace: WorkspaceRecord): WorkspaceProvider {
    return providers[workspace.provider]
  }

  /** Git 能力由 `@ursi/git` 经引擎 exec 实现，file 与 ssh provider 一致；目标机没有 git 时报 `git_unavailable`。 */
  function gitOf(workspace: WorkspaceRecord): GitClient {
    return providerOf(workspace).git
  }

  // 状态文件写盘串行化：连续 add/rename/remove 的读改写按调用顺序落盘。
  let persistChain: Promise<void> = Promise.resolve()

  /** 原子落盘：同目录临时文件 + rename。调用方先构造好落盘快照，再改内存。 */
  function persistNow(snapshot: WorkspaceConfig[]): Promise<void> {
    if (!stateFile) return Promise.resolve()
    const write = persistChain.then(async () => {
      await fs.mkdir(path.dirname(stateFile), { recursive: true })
      const temp = path.join(path.dirname(stateFile), `.${path.basename(stateFile)}.tmp-${process.pid}`)
      await fs.writeFile(temp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8')
      await fs.rename(temp, stateFile)
    })
    persistChain = write.catch(() => {})
    return write
  }

  /** 从状态文件加载清单；文件损坏或条目非法直接抛错（fail fast，不静默回退）。 */
  async function loadStateFile(): Promise<boolean> {
    if (!stateFile) return false
    let raw: string
    try {
      raw = readFileSync(stateFile, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (error) {
      throw new Error(`状态文件不是合法 JSON：${stateFile}（${error instanceof Error ? error.message : String(error)}）`)
    }
    if (!Array.isArray(parsed)) throw new Error(`状态文件应为 workspace 数组：${stateFile}`)
    const seen = new Set<string>()
    const configs = parsed.map((item) => {
      const config = parseWorkspaceSeed(item, stateFile)
      if (seen.has(config.id)) throw new Error(`状态文件中 workspace id 重复：${config.id}`)
      seen.add(config.id)
      return config
    })
    for (const config of configs) {
      workspaces.set(config.id, await probeWorkspace(config, providers))
    }
    return true
  }

  async function loadSeedConfigs(): Promise<void> {
    for (const config of seeds) {
      workspaces.set(config.id, await probeWorkspace(config, providers))
    }
    if (stateFile) {
      // 首次落盘：把种子清单固化为状态文件，此后状态文件是唯一事实源。
      await persistNow([...workspaces.values()].map(cleanConfig))
    }
  }

  await loadStateFile() || (await loadSeedConfigs())

  function getWorkspace(id: unknown): WorkspaceRecord {
    if (typeof id !== 'string') throw new ProviderError('bad_request', 400, 'workspaceId 缺失')
    const workspace = workspaces.get(id)
    if (!workspace) throw new ProviderError('workspace_not_found', 404, `workspace 不存在：${id}`)
    if (workspace.ready === false) {
      throw new ProviderError('workspace_not_ready', 503, workspace.error ?? 'workspace 未就绪')
    }
    return workspace
  }

  function infoOf(workspace: WorkspaceRecord): WorkspaceInfo {
    const provider = providerOf(workspace)
    return {
      id: workspace.id,
      label: workspace.label ?? workspace.id,
      description: workspace.description,
      provider: workspace.provider,
      root: workspace.root,
      ready: workspace.ready !== false,
      error: workspace.error,
      capabilities: {
        git: Boolean(provider.git),
        exec: typeof provider.exec === 'function',
      },
      ...(workspace.ephemeral ? { ephemeral: true } : {}),
    }
  }

  function workspaceList(): WorkspaceInfo[] {
    return [...workspaces.values()].map(infoOf)
  }

  /**
   * 任意目录浏览：给「添加目录」等未登记路径的选目录场景用，不经 workspace 清单、
   * 不受 root 约束（只读列目录）。目标是位置 URI 或本机简写，由对应 provider 解析与校验。
   * 本机 `~` 在这里展开；远程位置需要 ssh provider 可用。
   */
  async function browseDir(query: URLSearchParams): Promise<DirListingDto> {
    const raw = (query.get('path') ?? '').trim()
    if (!raw) throw new ProviderError('bad_request', 400, 'path 缺失')
    let target: Location
    try {
      target = parse(raw, { home: os.homedir() })
    } catch (error) {
      throw new ProviderError('bad_request', 400, error instanceof Error ? error.message : String(error))
    }
    const listing = await providers[target.scheme].browse(raw)
    return {
      location: listing.location.uri,
      parent: listing.parent?.uri ?? null,
      entries: listing.entries,
    }
  }

  /**
   * 任意位置新建目录：给「选目录时顺手建一层」用，与 browseDir 同形态，不经 workspace
   * 清单、不受 root 约束。目标是已存在的父目录（位置 URI 或本机简写），name 单段校验，
   * 建完返回新目录的规范位置 URI。远程位置需要 ssh provider 可用。
   */
  async function createDirAt(body: Record<string, unknown>): Promise<{ location: string }> {
    const raw = typeof body.target === 'string' ? body.target.trim() : ''
    if (!raw) throw new ProviderError('bad_request', 400, 'target 缺失')
    if (typeof body.name !== 'string') throw new ProviderError('bad_request', 400, 'name 缺失')
    let scheme: Scheme
    try {
      scheme = parse(raw, { home: os.homedir() }).scheme
    } catch (error) {
      throw new ProviderError('bad_request', 400, error instanceof Error ? error.message : String(error))
    }
    const location = await providers[scheme].createDir(raw, body.name)
    return { location: location.uri }
  }

  /** 仅抽取需要落盘的固定目录（跳过临时跟随条目）。 */
  function persistedConfigs(): WorkspaceConfig[] {
    return [...workspaces.values()].filter((item) => !item.ephemeral).map(cleanConfig)
  }

  /** 解析并规范化目录根：共用 addWorkspace 与 followWorkspace 的校验逻辑。 */
  async function realizeRoot(root: unknown): Promise<Location> {
    if (typeof root !== 'string' || root.length === 0) {
      throw new ProviderError('bad_request', 400, `root 必须是位置 URI：${JSON.stringify(root)}`)
    }
    let scheme: Scheme
    try {
      scheme = parse(root, { home: os.homedir() }).scheme
    } catch (error) {
      throw new ProviderError('bad_request', 400, error instanceof Error ? error.message : String(error))
    }
    return providers[scheme].realize(root)
  }

  /** 运行时添加目录：位置 URI → provider 规范化（本机 realpath / 远程 realpath）→ 必须是目录 → 位置键 id → 落盘 → 入清单。 */
  async function addWorkspace(body: Record<string, unknown>): Promise<WorkspaceInfo> {
    const realRoot = await realizeRoot(body.root)
    const id = await workspaceIdOf(realRoot)
    let promote: WorkspaceRecord | null = null
    for (const workspace of workspaces.values()) {
      if (workspace.realRoot?.uri === realRoot.uri) {
        if (workspace.ephemeral) {
          promote = workspace
          continue
        }
        throw new ProviderError('exists', 409, `目录已在清单中：${workspace.label}（${realRoot.uri}）`)
      }
      if (workspace.id === id && !workspace.ephemeral) {
        throw new ProviderError('exists', 409, `workspace id 冲突：${id}`)
      }
    }
    const label =
      typeof body.label === 'string' && body.label.trim()
        ? body.label.trim()
        : promote?.label ?? labelFromRoot(realRoot)
    const config: WorkspaceConfig = { id, label, provider: realRoot.scheme, root: realRoot.uri }
    const record: WorkspaceRecord = promote
      ? { ...promote, ...config, ephemeral: undefined }
      : await probeWorkspace(config, providers)
    await persistNow(persistedConfigs().filter((item) => item.id !== id).concat(config))
    workspaces.set(id, record)
    return infoOf(record)
  }

  /** 临时跟随目录：若已在固定清单里则直接复用；否则只替换内存里的临时槽位，不写入 workspaces.json。 */
  async function followWorkspace(body: Record<string, unknown>): Promise<WorkspaceInfo> {
    const realRoot = await realizeRoot(body.root)
    const id = await workspaceIdOf(realRoot)
    for (const workspace of workspaces.values()) {
      if (!workspace.ephemeral && (workspace.realRoot?.uri === realRoot.uri || workspace.id === id)) {
        return infoOf(workspace)
      }
    }
    const existing = workspaces.get(id)
    if (existing?.ephemeral && existing.realRoot?.uri === realRoot.uri) {
      return infoOf(existing)
    }
    for (const [key, item] of workspaces.entries()) {
      if (item.ephemeral) workspaces.delete(key)
    }
    const label = typeof body.label === 'string' && body.label.trim() ? body.label.trim() : labelFromRoot(realRoot)
    const config: WorkspaceConfig = { id, label, provider: realRoot.scheme, root: realRoot.uri }
    const record: WorkspaceRecord = { ...(await probeWorkspace(config, providers)), ephemeral: true }
    workspaces.set(id, record)
    return infoOf(record)
  }

  /** 重命名只改显示名；id 与 root 不变，前端 FileKey 与草稿无需迁移。 */
  async function renameWorkspace(body: Record<string, unknown>): Promise<WorkspaceInfo> {
    const workspace = getWorkspace(body.workspaceId)
    if (workspace.ephemeral) {
      throw new ProviderError('bad_request', 400, '临时跟随目录不支持重命名，请先固定到目录列表')
    }
    // 按键存在判断：传空字符串 description 表示清除说明；label 不允许空。
    const hasLabel = typeof body.label === 'string'
    const hasDescription = typeof body.description === 'string'
    if (!hasLabel && !hasDescription) {
      throw new ProviderError('bad_request', 400, 'label 与 description 至少提供一项')
    }
    const label = hasLabel ? body.label.trim() : undefined
    const description = hasDescription ? body.description.trim() : undefined
    if (hasLabel && !label) {
      throw new ProviderError('bad_request', 400, 'label 不能为空字符串')
    }
    if ((label && label.length > 255) || (description && description.length > 500)) {
      throw new ProviderError('bad_request', 400, 'label 超过 255 字符或 description 超过 500 字符')
    }
    const renamed: WorkspaceRecord = {
      ...workspace,
      label: label ?? workspace.label,
      description: hasDescription ? description || undefined : workspace.description,
    }
    await persistNow(
      persistedConfigs().map((item) => (item.id === workspace.id ? cleanConfig({ ...renamed, realRoot: null }) : item)),
    )
    workspaces.set(workspace.id, renamed)
    return infoOf(renamed)
  }

  /** 从清单移除；只动清单，不删文件系统。允许移除未就绪（root 已消失）的条目。 */
  async function removeWorkspace(body: Record<string, unknown>): Promise<{ ok: true }> {
    const id = body.workspaceId
    if (typeof id !== 'string') throw new ProviderError('bad_request', 400, 'workspaceId 缺失')
    const target = workspaces.get(id)
    if (!target) throw new ProviderError('workspace_not_found', 404, `workspace 不存在：${id}`)
    if (!target.ephemeral) {
      await persistNow(persistedConfigs().filter((item) => item.id !== id))
    }
    workspaces.delete(id)
    return { ok: true }
  }

  /**
   * 设备注册表：`ssh://<设备名>` 里的设备名到此换取 ssh 参数。
   * 设备清单是 fs-web 自己管理的事实，不向其它模块查询。
   */
  function deviceList(): { name: string; command: string; createdAt: string; updatedAt: string }[] {
    return store.list().map(({ name, command, createdAt, updatedAt }) => ({ name, command, createdAt, updatedAt }))
  }

  function requireString(value: unknown, field: string): string {
    if (typeof value !== 'string') throw new ProviderError('bad_request', 400, `${field} 缺失`)
    return value
  }

  function assertDeviceName(raw: unknown): string {
    const name = requireString(raw, 'name').trim()
    if (!isValidDevice(name)) throw new ProviderError('bad_request', 400, DEVICE_NAME_RULE)
    return name
  }

  function getDevice(name: string): Device {
    const device = store.get(name)
    if (!device) throw new ProviderError('device_not_found', 404, `没有名为 ${name} 的设备`)
    return device
  }

  /** 新增一台设备；名称或命令非法不落库，重名 409。 */
  function addDevice(body: Record<string, unknown>): Device {
    const name = assertDeviceName(body.name)
    const command = validateSshCommand(requireString(body.command, 'command'))
    if (store.get(name)) throw new ProviderError('exists', 409, `设备已存在：${name}`)
    return store.insert(name, command)
  }

  /** 连接自检：只跑一次 `hostname`，不写库；失败原因原样返回给前端展示。 */
  async function testDeviceCommand(
    body: Record<string, unknown>,
  ): Promise<{ ok: boolean; detail: string | null }> {
    const command = validateSshCommand(requireString(body.command, 'command'))
    try {
      const host = await probeConnection(command)
      return { ok: true, detail: host || null }
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) }
    }
  }

  /** 批量导入：每条独立校验与插入，单条失败只记原因，其余照常导入。 */
  function importDevices(
    body: Record<string, unknown>,
  ): { imported: { name: string }[]; failed: { name: string; reason: string }[] } {
    const entries = body.devices
    if (!Array.isArray(entries)) throw new ProviderError('bad_request', 400, 'devices 必须是数组')
    const imported: { name: string }[] = []
    const failed: { name: string; reason: string }[] = []
    for (const entry of entries as unknown[]) {
      if (typeof entry !== 'object' || entry === null) {
        failed.push({ name: '（空名称）', reason: '条目不是对象' })
        continue
      }
      const item = entry as Record<string, unknown>
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      const display = name || '（空名称）'
      try {
        if (!isValidDevice(name)) throw new ProviderError('bad_request', 400, DEVICE_NAME_RULE)
        const command = validateSshCommand(requireString(item.command, 'command'))
        if (store.get(name)) throw new ProviderError('exists', 409, '同名设备已存在')
        store.insert(name, command)
        imported.push({ name })
      } catch (error) {
        failed.push({ name: display, reason: error instanceof Error ? error.message : String(error) })
      }
    }
    return { imported, failed }
  }

  /** 改名与改命令都是可选字段，至少给一项；名称非法或重名不落库。 */
  function updateDevice(body: Record<string, unknown>): void {
    const name = requireString(body.name, 'name').trim()
    if (!store.get(name)) throw new ProviderError('not_found', 404, `设备不存在：${name}`)
    const patch: DevicePatch = {}
    if (body.newName !== undefined) patch.name = assertDeviceName(body.newName)
    if (body.command !== undefined) patch.command = validateSshCommand(requireString(body.command, 'command'))
    if (patch.name === undefined && patch.command === undefined) {
      throw new ProviderError('bad_request', 400, 'newName 与 command 至少提供一项')
    }
    store.update(name, patch)
  }

  function removeDevice(body: Record<string, unknown>): void {
    const name = requireString(body.name, 'name').trim()
    if (!store.remove(name)) throw new ProviderError('not_found', 404, `设备不存在：${name}`)
  }

  const MAX_BODY_BYTES = 5 * 1024 * 1024 // 保存请求体上限：2MB 文本 + JSON 余量
  const MAX_UPLOAD_BYTES = 30 * 1024 * 1024 // 上传请求体上限：与 download 30MB 对称，也在引擎 32MiB 帧上限内

  function readBinaryBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = []
      let total = 0
      req.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > maxBytes) {
          reject(new ProviderError('too_large', 413, `请求体超过 ${maxBytes} 字节`))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })
  }

  async function readBody(req: http.IncomingMessage): Promise<string> {
    return (await readBinaryBody(req, MAX_BODY_BYTES)).toString('utf8')
  }

  async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
    const raw = await readBody(req)
    if (raw.length === 0) return {}
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new ProviderError('bad_request', 400, '请求体应为 JSON 对象')
      }
      return parsed as Record<string, unknown>
    } catch (error) {
      if (error instanceof ProviderError) throw error
      throw new ProviderError('bad_request', 400, `请求体不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function send(res: http.ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  /** path 字段：相对 workspace root 的 segments。 */
  function pathOf(body: Record<string, unknown>): string[] {
    return Array.isArray(body.path) ? (body.path as unknown[]) : []
  }

  /**
   * 跨站防护：浏览器发起的跨站请求必带 Origin。拒绝 Origin 主机既不是回环地址、
   * 也不等于 Host 头主机名的请求（挡住恶意网页盲打本服务）；curl 等无 Origin 的客户端不受影响。
   * 对只读 raw 静态预览路由，放行沙箱 iframe（Origin: null）发起的同级资源请求。
   */
  function assertSameOrigin(req: http.IncomingMessage, allowNullOrigin = false): void {
    const origin = req.headers.origin
    if (!origin) return
    if (allowNullOrigin && origin === 'null') return
    let parsed: URL
    try {
      parsed = new URL(origin)
    } catch {
      throw new ProviderError('forbidden_origin', 403, `Origin 不合法：${origin}`)
    }
    const hostname = parsed.hostname
    if (hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1') return
    const host = req.headers.host ?? ''
    // Host 头形如 host:port；IPv6 是 [::1]:port。
    const hostName = host.startsWith('[')
      ? host.slice(1, host.indexOf(']'))
      : host.includes(':')
        ? host.slice(0, host.lastIndexOf(':'))
        : host
    if (hostname === hostName) return
    throw new ProviderError('forbidden_origin', 403, `拒绝跨站请求：Origin ${origin} 与服务主机不符`)
  }

  const MIME_BY_EXT: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
    '.bmp': 'image/bmp',
    '.avif': 'image/avif',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.ttf': 'font/ttf',
    '.otf': 'font/otf',
    '.txt': 'text/plain; charset=utf-8',
    '.md': 'text/plain; charset=utf-8',
    '.xml': 'application/xml; charset=utf-8',
    '.wasm': 'application/wasm',
    '.pdf': 'application/pdf',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
    '.wav': 'audio/wav',
  }

  function mimeOf(filename: string, fallback: string): string {
    const ext = path.extname(filename).toLowerCase()
    return MIME_BY_EXT[ext] ?? fallback
  }

  async function handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    const prefix = '/api/fs-web/'
    if (!pathname.startsWith(prefix)) {
      send(res, 404, { code: 'bad_request', message: '未知接口' } satisfies ApiError)
      return
    }
    const route = pathname.slice(prefix.length).replace(/\/+$/, '')
    const rawRoute = /^raw\/([^/]+)(?:\/(.*))?$/.exec(route)
    assertSameOrigin(req, req.method === 'GET' && rawRoute !== null)

    if (req.method === 'GET' && rawRoute) {
      let workspaceId: string
      let segments: string[]
      try {
        workspaceId = decodeURIComponent(rawRoute[1]!)
        const rest = rawRoute[2] ?? ''
        segments = rest ? rest.split('/').filter(Boolean).map((s) => decodeURIComponent(s)) : []
      } catch {
        throw new ProviderError('bad_request', 400, 'URL 路径编码非法')
      }
      const workspace = getWorkspace(workspaceId)
      const provider = providerOf(workspace)
      const isDirRequest = segments.length === 0 || (await provider.stat(workspace, segments)).type === 'dir'
      if (isDirRequest) {
        if (!pathname.endsWith('/')) {
          const search = new URL(req.url ?? '/', 'http://localhost').search
          res.writeHead(302, {
            location: `${pathname}/${search}`,
            'cache-control': 'no-store',
          })
          res.end()
          return
        }
        segments = [...segments, 'index.html']
      }
      const { filename, mime, data } = await provider.download(workspace, segments)
      res.writeHead(200, {
        'content-type': mimeOf(filename, mime),
        'content-length': String(data.length),
        'cache-control': 'no-store',
      })
      res.end(data)
      return
    }

    if (req.method === 'GET' && route === 'workspaces') {
      send(res, 200, workspaceList())
      return
    }

    if (req.method === 'GET' && route === 'browse') {
      send(res, 200, await browseDir(new URL(req.url ?? '/', 'http://localhost').searchParams))
      return
    }

    if (req.method === 'POST' && route === 'create-dir') {
      send(res, 200, await createDirAt(await readJsonBody(req)))
      return
    }

    // 二进制文件上传：元数据走 query（workspaceId、JSON 编码的 path、可选 overwrite），
    // 请求体为原始字节流（上限 30MB），走引擎原子写，本机与 SSH 远程一致。
    if (req.method === 'POST' && route === 'upload') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams
      const workspace = getWorkspace(query.get('workspaceId'))
      const rawPath = query.get('path')
      if (!rawPath) throw new ProviderError('bad_request', 400, 'path 缺失')
      let parsedPath: unknown
      try {
        parsedPath = JSON.parse(rawPath)
      } catch {
        throw new ProviderError('bad_request', 400, 'path 不是合法 JSON 数组')
      }
      if (!Array.isArray(parsedPath) || parsedPath.some((seg) => typeof seg !== 'string')) {
        throw new ProviderError('bad_request', 400, 'path 必须是字符串数组')
      }
      const overwrite = query.get('overwrite') === 'true'
      const data = await readBinaryBody(req, MAX_UPLOAD_BYTES)
      const result = await providerOf(workspace).write(workspace, parsedPath as string[], data, { overwrite })
      send(res, 200, result)
      return
    }

    if (req.method === 'GET' && route === 'devices') {
      send(res, 200, { devices: deviceList() })
      return
    }

    if (req.method === 'GET' && route === 'ssh-config/hosts') {
      send(res, 200, { hosts: await discoverSshHosts() })
      return
    }

    // 设备名进路径：先按设备名规则校验，非法名不查库。
    const sshArgsRoute = /^devices\/([^/]+)\/ssh-args$/.exec(route)
    if (req.method === 'GET' && sshArgsRoute) {
      const name = decodeURIComponent(sshArgsRoute[1]!)
      if (!isValidDevice(name)) throw new ProviderError('bad_request', 400, DEVICE_NAME_RULE)
      send(res, 200, { name, args: commandSshArgs(getDevice(name).command) })
      return
    }

    if (req.method !== 'POST') {
      send(res, 405, {
        code: 'bad_request',
        message:
          '本服务除 GET workspaces、GET browse、GET devices、GET devices/{name}/ssh-args、GET ssh-config/hosts、GET raw/{workspaceId}/* 外一律 POST + JSON',
      } satisfies ApiError)
      return
    }

    // 设备注册表路由：自己解析设备名，与 workspace 校验无关。
    if (
      route === 'devices' ||
      route === 'devices-test' ||
      route === 'devices-ping' ||
      route === 'devices-import' ||
      route === 'devices-update' ||
      route === 'devices-remove'
    ) {
      const body = await readJsonBody(req)
      if (route === 'devices') {
        send(res, 201, { name: addDevice(body).name })
      } else if (route === 'devices-test') {
        send(res, 200, await testDeviceCommand(body))
      } else if (route === 'devices-ping') {
        const name = assertDeviceName(body.name)
        getDevice(name)
        const ping = await resourceProvider.pingDevice?.(name)
        send(res, 200, { ok: true, ...ping })
      } else if (route === 'devices-import') {
        send(res, 200, importDevices(body))
      } else if (route === 'devices-update') {
        updateDevice(body)
        send(res, 200, { success: true })
      } else {
        removeDevice(body)
        send(res, 200, { success: true })
      }
      return
    }

    // workspace 清单管理路由：自己解析 workspaceId（remove 允许处理未就绪条目，不走 ready 守卫）。
    if (
      route === 'workspaces-add' ||
      route === 'workspaces-follow' ||
      route === 'workspaces-rename' ||
      route === 'workspaces-remove'
    ) {
      const body = await readJsonBody(req)
      if (route === 'workspaces-add') {
        send(res, 200, await addWorkspace(body))
      } else if (route === 'workspaces-follow') {
        send(res, 200, await followWorkspace(body))
      } else if (route === 'workspaces-rename') {
        send(res, 200, await renameWorkspace(body))
      } else {
        send(res, 200, await removeWorkspace(body))
      }
      return
    }

    const body = await readJsonBody(req)
    const workspace = getWorkspace(body.workspaceId)
    const segments = pathOf(body)

    switch (route) {
      case 'list': {
        send(res, 200, { entries: await providerOf(workspace).list(workspace, segments) })
        return
      }
      case 'read': {
        send(res, 200, await providerOf(workspace).read(workspace, segments))
        return
      }
      case 'download': {
        const { filename, mime, data } = await providerOf(workspace).download(workspace, segments)
        const asciiFallback = filename.replace(/[^\x20-\x7e]|["\\]/g, '_')
        res.writeHead(200, {
          'content-type': mime,
          'content-length': String(data.length),
          'content-disposition': `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'cache-control': 'no-store',
        })
        res.end(data)
        return
      }
      case 'write': {
        if (typeof body.content !== 'string') {
          throw new ProviderError('bad_request', 400, 'content 缺失')
        }
        const result = await providerOf(workspace).write(workspace, segments, body.content, {
          expectMtime: typeof body.expectMtime === 'number' ? body.expectMtime : undefined,
          overwrite: body.overwrite === true,
        })
        send(res, 200, result)
        return
      }
      case 'stat': {
        send(res, 200, await providerOf(workspace).stat(workspace, segments))
        return
      }
      case 'git-status':
      case 'git-branches':
      case 'git-push':
      case 'git-pull':
      case 'git-diff':
      case 'git-stage':
      case 'git-unstage':
      case 'git-discard':
      case 'git-commit':
      case 'git-log': {
        const git = gitOf(workspace)
        const root = workspace.root
        switch (route) {
          case 'git-status':
            send(res, 200, await git.status(root))
            return
          case 'git-branches':
            send(res, 200, await git.branches(root))
            return
          case 'git-push':
            send(res, 200, await git.push(root))
            return
          case 'git-pull':
            send(res, 200, await git.pull(root))
            return
          case 'git-diff': {
            const rawScope = body.scope
            const scope: GitDiffScope = rawScope === undefined ? 'unstaged' : (rawScope as GitDiffScope)
            if (scope !== 'unstaged' && scope !== 'staged' && scope !== 'last-commit') {
              throw new ProviderError('bad_request', 400, `非法 diff scope：${String(rawScope)}`)
            }
            send(res, 200, await git.diff(root, segments, scope))
            return
          }
          case 'git-stage':
            send(res, 200, await git.stage(root, segments))
            return
          case 'git-unstage':
            send(res, 200, await git.unstage(root, segments))
            return
          case 'git-discard':
            send(res, 200, await git.discard(root, segments))
            return
          case 'git-commit': {
            if (typeof body.message !== 'string') {
              throw new ProviderError('bad_request', 400, 'message 缺失')
            }
            send(res, 200, await git.commit(root, body.message))
            return
          }
          case 'git-log': {
            const limit = typeof body.limit === 'number' ? body.limit : undefined
            send(res, 200, await git.log(root, limit))
            return
          }
        }
        break
      }
      case 'exec': {
        const exec = providerOf(workspace).exec
        if (typeof exec !== 'function') {
          throw new ProviderError('bad_request', 400, '当前 provider 不支持命令执行')
        }
        if (typeof body.command !== 'string' || !body.command.trim()) {
          throw new ProviderError('bad_request', 400, 'command 缺失')
        }
        const args = Array.isArray(body.args) ? body.args.filter((a): a is string => typeof a === 'string') : []
        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : undefined
        // exec 的 cwd 是一个位置而不是「根下的一段」，所以先把 segments 拼成位置 URI。
        // 拼出来的路径是否在 workspace 内，由 exec 自己 realpath 后的落点决定；这里不做越界拦截。
        send(res, 200, await exec(workspaceChildUri(workspace, segments), body.command, args, timeoutMs))
        return
      }
      case 'mkdir': {
        send(res, 200, await providerOf(workspace).mkdir(workspace, segments))
        return
      }
      case 'rename': {
        if (typeof body.newName !== 'string') {
          throw new ProviderError('bad_request', 400, 'newName 缺失')
        }
        send(res, 200, await providerOf(workspace).rename(workspace, segments, body.newName))
        return
      }
      case 'delete': {
        await providerOf(workspace).delete(workspace, segments)
        send(res, 200, { ok: true })
        return
      }
      default:
        send(res, 404, { code: 'bad_request', message: `未知接口：${route}` } satisfies ApiError)
    }
  }

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname
    handle(req, res, pathname).catch((error) => {
      if (res.writableEnded) return
      if (error instanceof ProviderError) {
        send(res, error.status, { code: error.code, message: error.message } satisfies ApiError)
        return
      }
      send(res, 500, {
        code: 'io',
        message: error instanceof Error ? error.message : String(error),
      } satisfies ApiError)
    })
  })
  // 库句柄与长连接 SSH 会话随服务关闭释放。
  server.on('close', () => {
    store.close()
    void resourceProvider.shutdown?.()
  })
  return server
}

interface StartOptions {
  host?: string
  port?: number
}

export async function start(options: StartOptions = {}): Promise<http.Server> {
  const configs = loadWorkspaceConfig(process.env)
  const stateFile = process.env.FS_WEB_STATE || defaultStateFile()
  const devicesDb = process.env.FS_WEB_DEVICES_DB || defaultDevicesDb()
  const host = options.host ?? process.env.FS_WEB_HOST ?? '0.0.0.0'
  const port = options.port ?? Number(process.env.FS_WEB_PORT ?? 8199)
  const server = await createServer(configs, { stateFile, devicesDb })
  await new Promise<void>((resolve) => server.listen(port, host, resolve))
  console.log(`fs-web listening on http://${host}:${port}（状态文件：${stateFile}；设备库：${devicesDb}）`)
  return server
}

// 直接运行时启动：node fs-web/server/src/server.ts --host 0.0.0.0 --port 8199
const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href
if (isMain) {
  const args = process.argv.slice(2)
  const flag = (name: string): string | undefined => {
    const index = args.indexOf(name)
    return index >= 0 ? args[index + 1] : undefined
  }
  void start({ host: flag('--host'), port: flag('--port') ? Number(flag('--port')) : undefined })
}
