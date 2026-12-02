import type {
  TriggerPriority,
  TriggerSourceAdapter,
  TriggerSourceKind,
  TriggerWorkItem,
} from './types'

export const SOURCE_KIND_LABELS: Record<TriggerSourceKind, string> = {
  github: 'GitHub Issues / PR',
}

export const SOURCE_KIND_SHORT: Record<TriggerSourceKind, string> = {
  github: 'GitHub',
}

export const PRIORITY_LABELS: Record<TriggerPriority, string> = {
  high: '高优 (High)',
  medium: '常规 (Medium)',
  low: '低优 (Low)',
}

export const DEFAULT_ADAPTERS: TriggerSourceAdapter[] = [
  {
    id: 'adapter-github-main',
    name: 'GitHub Issues & PR Reviews',
    kind: 'github',
    description: '拉取仓库 Bug 报告、PR 审查请求与 CI 流水线失败工单',
    enabled: true,
    endpoint: 'github://ursi-flow/issues',
    defaultProjectName: 'ursi-flow',
    defaultLocationUri: 'file:///data/dev/ursi-flow',
    defaultTags: ['ursi-flow', 'github', 'dev'],
  },
]

const BASE_TIME = 1764500000000

export const INITIAL_WORK_ITEMS: TriggerWorkItem[] = [
  {
    id: 'trg-gh-402',
    externalId: 'GH-402',
    adapterId: 'adapter-github-main',
    sourceKind: 'github',
    title: '工作区跨模块传递远程目录时需统一校验 ssh:// 位置契约 URI',
    rawBody: [
      'GitHub Issue #402 · opened by @linus-dev',
      'Repository: ursi-flow',
      '正文:',
      '当用户在外部工单或待办任务里绑定远程网关目录（如 `ssh://nm105/etc/dae`）并流转给 Router 时，必须保持完整的位置契约 URI，不能退化成裸路径 `/etc/dae`，否则下游执行器无法区分是本机还是远程设备。',
      '验收条件: 覆盖 locationUri 透传与 DirCompleter 远程设备选择。',
    ].join('\n'),
    requester: 'github:@linus-dev',
    priority: 'high',
    tags: ['ursi-flow', 'location-uri', 'workspace-shell'],
    projectName: 'ursi-flow',
    locationUri: 'file:///data/dev/ursi-flow',
    status: 'pending',
    createdAt: BASE_TIME - 1000 * 60 * 42,
  },
  {
    id: 'trg-gh-409',
    externalId: 'GH-409',
    adapterId: 'adapter-github-main',
    sourceKind: 'github',
    title: 'PR #409 Review: kb-web 章节切片接口支持二级标题锚点精确截取',
    rawBody: [
      'GitHub Pull Request #409 · review requested from @arch-team',
      '变更路径: apps/kb-web/server/src/git-kb.ts',
      '说明: Router Agent 在检索体系长文 (kind: article) 时按 `path#章节名` 只读取对应二级章节，请核对边界用例与空仓降级逻辑。',
    ].join('\n'),
    requester: 'github:@arch-team',
    priority: 'medium',
    tags: ['kb-web', 'pr-review', 'ursi-flow'],
    projectName: 'ursi-flow',
    locationUri: 'file:///data/dev/ursi-flow',
    status: 'pending',
    createdAt: BASE_TIME - 1000 * 60 * 110,
  },
]

/**
 * 点击「同步拉取（Sync）」时，GitHub 适配器按批次发现的模拟增量外部工单池。
 */
export const ADAPTER_SYNC_FEED_POOL: Array<Omit<TriggerWorkItem, 'id' | 'status' | 'createdAt'>> = [
  {
    externalId: 'GH-415',
    adapterId: 'adapter-github-main',
    sourceKind: 'github',
    title: 'CI Nightly Report: shell-web 组合根全模块 tsc --noEmit 联合类型检查',
    rawBody: [
      'GitHub Actions Workflow · Nightly Typecheck',
      '要求确保 trigger-web、todo-web、router-web、kb-web 在 apps/shell-web 组合根下严格满足 MODULE-CONTRACT 第 8 节类型契约。',
    ].join('\n'),
    requester: 'github:actions-bot',
    priority: 'high',
    tags: ['ursi-flow', 'ci', 'typecheck'],
    projectName: 'ursi-flow',
    locationUri: 'file:///data/dev/ursi-flow',
  },
  {
    externalId: 'GH-418',
    adapterId: 'adapter-github-main',
    sourceKind: 'github',
    title: 'Issue #418: nm105 网关 dae 配置变更前需先校验语法再 reload',
    rawBody: [
      'GitHub Issue #418 · opened by @netops-oncall',
      '目标位置: ssh://nm105/etc/dae',
      '说明: 变更 /etc/dae/config.dae 后严禁直接 kill -9 主进程，必须先执行 dae validate 并使用 dae reload 平滑重载。',
    ].join('\n'),
    requester: 'github:@netops-oncall',
    priority: 'high',
    tags: ['nm105', 'dae', 'netops'],
    projectName: 'edge-gateway',
    locationUri: 'ssh://nm105/etc/dae',
  },
]

export interface GithubTarget {
  owner: string
  repo: string
  issueNumber?: number
}

export interface GithubApiIssue {
  number: number
  title: string
  body?: string | null
  html_url?: string
  user?: { login?: string } | null
  labels?: Array<{ name?: string } | string>
  created_at?: string
  pull_request?: unknown
}

/**
 * 解析 GitHub 仓库或 Issue 引用：
 * 支持 `owner/repo`、`owner/repo#123`、`https://github.com/owner/repo(/issues/123)`、`github://owner/repo(/issues)`。
 */
export function parseGithubTarget(raw: string): GithubTarget | null {
  const input = raw.trim()
  if (!input) return null

  const urlMatch = input.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:\/(?:issues|pull)\/(\d+)|\/issues|\/pulls|\/)?(?:\?.*|#.*)?$/i,
  )
  if (urlMatch) {
    return {
      owner: urlMatch[1]!,
      repo: urlMatch[2]!,
      issueNumber: urlMatch[3] ? Number(urlMatch[3]) : undefined,
    }
  }

  const schemeMatch = input.match(
    /^github:\/\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\/(?:issues|pulls))?\/?$/i,
  )
  if (schemeMatch) {
    return {
      owner: schemeMatch[1]!,
      repo: schemeMatch[2]!,
    }
  }

  const shortMatch = input.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:#(\d+))?$/)
  if (shortMatch) {
    return {
      owner: shortMatch[1]!,
      repo: shortMatch[2]!,
      issueNumber: shortMatch[3] ? Number(shortMatch[3]) : undefined,
    }
  }

  return null
}

function inferPriorityFromLabels(labels: string[]): TriggerPriority {
  const lower = labels.map((l) => l.toLowerCase())
  if (lower.some((l) => /\b(p0|high|critical|urgent|blocker)\b/.test(l))) return 'high'
  if (lower.some((l) => /\b(p2|low|minor)\b/.test(l))) return 'low'
  return 'medium'
}

/**
 * 将 GitHub REST API 返回的 Issue 对象映射为 TriggerWorkItem 入列结构。
 */
export function mapGithubIssueToWorkItem(
  issue: GithubApiIssue,
  fullRepo: string,
  defaults?: {
    adapterId?: string
    projectName?: string
    locationUri?: string
    defaultTags?: string[]
  },
): Partial<TriggerWorkItem> & { title: string } {
  const labelNames = (issue.labels ?? [])
    .map((l) => (typeof l === 'string' ? l : l.name ?? ''))
    .map((s) => s.trim())
    .filter(Boolean)
  const mergedTags = Array.from(
    new Set([...labelNames, ...(defaults?.defaultTags ?? ['github'])]),
  )
  const repoShort = fullRepo.split('/')[1] || fullRepo
  const createdAt = issue.created_at ? Date.parse(issue.created_at) : Date.now()

  return {
    externalId: `${fullRepo}#${issue.number}`,
    externalUrl: issue.html_url || `https://github.com/${fullRepo}/issues/${issue.number}`,
    adapterId: defaults?.adapterId,
    sourceKind: 'github',
    title: issue.title?.trim() || `${fullRepo}#${issue.number}`,
    rawBody: issue.body?.trim() || `(GitHub ${issue.pull_request ? 'PR' : 'Issue'} #${issue.number} 无正文)`,
    requester: issue.user?.login ? `@${issue.user.login}` : 'github',
    priority: inferPriorityFromLabels(labelNames),
    tags: mergedTags,
    projectName: defaults?.projectName?.trim() || repoShort,
    locationUri: defaults?.locationUri?.trim() || 'file:///data/dev/ursi-flow',
    createdAt: Number.isFinite(createdAt) ? createdAt : Date.now(),
  }
}

/**
 * 直连 GitHub REST API 拉取指定仓库 Issues 或单条 Issue。
 */
export async function fetchGithubIssues(params: {
  target: string
  token?: string
  state?: 'open' | 'closed' | 'all'
  perPage?: number
  adapterId?: string
  defaultProjectName?: string
  defaultLocationUri?: string
  defaultTags?: string[]
  fetchImpl?: typeof fetch
}): Promise<{ repo: string; items: Array<Partial<TriggerWorkItem> & { title: string }> }> {
  const parsed = parseGithubTarget(params.target)
  if (!parsed) {
    throw new Error(
      `无法识别的 GitHub 目标 "${params.target}"，请使用 owner/repo 或 https://github.com/owner/repo/issues/123`,
    )
  }

  const fullRepo = `${parsed.owner}/${parsed.repo}`
  const apiUrl = parsed.issueNumber
    ? `https://api.github.com/repos/${fullRepo}/issues/${parsed.issueNumber}`
    : `https://api.github.com/repos/${fullRepo}/issues?state=${params.state ?? 'open'}&per_page=${params.perPage ?? 20}`

  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
  }
  if (params.token?.trim()) {
    headers.Authorization = `Bearer ${params.token.trim()}`
  }

  const doFetch = params.fetchImpl ?? fetch
  const res = await doFetch(apiUrl, { headers })
  if (!res.ok) {
    let detail = ''
    try {
      const errJson = (await res.json()) as { message?: string }
      if (errJson?.message) detail = `: ${errJson.message}`
    } catch {
      // ignore non-json error body
    }
    if (res.status === 401) {
      throw new Error(`GitHub 认证失败 (401)${detail}`)
    }
    if (res.status === 403 || res.status === 429) {
      throw new Error(
        `GitHub API 速率受限或无权限 (${res.status})，请在配置中填写 GitHub Token 后重试${detail}`,
      )
    }
    if (res.status === 404) {
      throw new Error(`未找到 GitHub 仓库或 Issue (${fullRepo})${detail}`)
    }
    throw new Error(`GitHub API 请求失败 (${res.status})${detail}`)
  }

  const data = (await res.json()) as GithubApiIssue | GithubApiIssue[]
  const list = Array.isArray(data) ? data : [data]
  const defaults = {
    adapterId: params.adapterId,
    projectName: params.defaultProjectName,
    locationUri: params.defaultLocationUri,
    defaultTags: params.defaultTags,
  }
  return {
    repo: fullRepo,
    items: list.map((issue) => mapGithubIssueToWorkItem(issue, fullRepo, defaults)),
  }
}

/**
 * 将外部工作单格式化为写入 `todo-web` 任务 `log` 的结构化上下文记录。
 */
export function formatTriggerItemForTodoLog(item: TriggerWorkItem): string {
  const kindLabel = SOURCE_KIND_LABELS[item.sourceKind] ?? item.sourceKind
  const tagLine = item.tags.length > 0 ? item.tags.map((t) => `#${t}`).join(' ') : '无'
  return [
    `### 外部工单来源 (${item.externalId})`,
    `- **平台适配器**: ${kindLabel} (\`${item.adapterId}\`)`,
    ...(item.externalUrl ? [`- **GitHub 链接**: ${item.externalUrl}`] : []),
    `- **发起人**: ${item.requester}`,
    `- **目标项目**: ${item.projectName || '未指定'}`,
    `- **位置契约 URI**: \`${item.locationUri || 'file:///data/dev/ursi-flow'}\``,
    `- **自由标签**: ${tagLine}`,
    '',
    '### 原始工单载荷',
    '```text',
    item.rawBody.trim() || '(无原始正文)',
    '```',
  ].join('\n')
}

/**
 * 解析粘贴的 GitHub JSON 工单载荷（支持单对象或数组）。
 */
export function parseWebhookJsonPayload(
  rawJson: string,
  fallbackAdapterId = 'adapter-github-main',
): Array<Partial<TriggerWorkItem> & { title: string }> {
  const parsed = JSON.parse(rawJson) as unknown
  const list = Array.isArray(parsed) ? parsed : [parsed]
  const results: Array<Partial<TriggerWorkItem> & { title: string }> = []

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue
    const obj = entry as Record<string, unknown>
    const title = typeof obj.title === 'string' ? obj.title.trim() : ''
    if (!title) {
      throw new Error('JSON 载荷中每条工单必须包含非空字符串字段 "title"')
    }
    const priorityRaw = typeof obj.priority === 'string' ? obj.priority : 'medium'
    const priority: TriggerPriority =
      priorityRaw === 'high' || priorityRaw === 'medium' || priorityRaw === 'low'
        ? priorityRaw
        : 'medium'
    const sourceKind: TriggerSourceKind = 'github'

    const tags = Array.isArray(obj.tags)
      ? obj.tags.map((t) => String(t).trim()).filter(Boolean)
      : typeof obj.tags === 'string'
        ? obj.tags
            .split(/[,，\s]+/)
            .map((t) => t.trim())
            .filter(Boolean)
        : ['github']

    results.push({
      externalId:
        typeof obj.externalId === 'string' && obj.externalId.trim()
          ? obj.externalId.trim()
          : `GH-${Math.floor(1000 + Math.random() * 9000)}`,
      externalUrl:
        typeof obj.externalUrl === 'string' && obj.externalUrl.trim()
          ? obj.externalUrl.trim()
          : typeof obj.html_url === 'string' && obj.html_url.trim()
            ? obj.html_url.trim()
            : undefined,
      adapterId:
        typeof obj.adapterId === 'string' && obj.adapterId.trim()
          ? obj.adapterId.trim()
          : fallbackAdapterId,
      sourceKind,
      title,
      rawBody:
        typeof obj.rawBody === 'string'
          ? obj.rawBody
          : typeof obj.body === 'string'
            ? obj.body
            : JSON.stringify(obj, null, 2),
      requester:
        typeof obj.requester === 'string' && obj.requester.trim()
          ? obj.requester.trim()
          : 'github:manual',
      priority,
      tags,
      projectName:
        typeof obj.projectName === 'string' && obj.projectName.trim()
          ? obj.projectName.trim()
          : 'ursi-flow',
      locationUri:
        typeof obj.locationUri === 'string' && obj.locationUri.trim()
          ? obj.locationUri.trim()
          : 'file:///data/dev/ursi-flow',
    })
  }

  if (results.length === 0) {
    throw new Error('未解析出任何有效的工单对象')
  }
  return results
}
