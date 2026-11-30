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

/**
 * 将外部工作单格式化为写入 `todo-web` 任务 `log` 的结构化上下文记录。
 */
export function formatTriggerItemForTodoLog(item: TriggerWorkItem): string {
  const kindLabel = SOURCE_KIND_LABELS[item.sourceKind] ?? item.sourceKind
  const tagLine = item.tags.length > 0 ? item.tags.map((t) => `#${t}`).join(' ') : '无'
  return [
    `### 外部工单来源 (${item.externalId})`,
    `- **平台适配器**: ${kindLabel} (\`${item.adapterId}\`)`,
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
