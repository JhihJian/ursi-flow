import type {
  TriggerPriority,
  TriggerSourceAdapter,
  TriggerSourceKind,
  TriggerWorkItem,
} from './types'

export const SOURCE_KIND_LABELS: Record<TriggerSourceKind, string> = {
  github: 'GitHub Issues / PR',
  feishu: '飞书 / IM 值班群',
  alert: '设备巡检告警',
  webhook: '手工 / Webhook 导入',
}

export const SOURCE_KIND_SHORT: Record<TriggerSourceKind, string> = {
  github: 'GitHub',
  feishu: '飞书值班',
  alert: '设备告警',
  webhook: 'Webhook',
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
  {
    id: 'adapter-feishu-oncall',
    name: '飞书运维值班群 (@ops)',
    kind: 'feishu',
    description: '汇聚飞书研发与运维值班群 @ops 报障、变更申请与配置协查',
    enabled: true,
    endpoint: 'feishu://chat-ops/oncall-netops',
    defaultProjectName: 'edge-gateway',
    defaultLocationUri: 'ssh://nm105/etc/dae',
    defaultTags: ['feishu', 'oncall', 'netops'],
  },
  {
    id: 'adapter-device-alert',
    name: '边缘设备与 Prometheus 巡检告警',
    kind: 'alert',
    description: '监控网关节点 ssh://nm105 断流、eBPF 丢包、证书到期与磁盘水位告警',
    enabled: true,
    endpoint: 'alertmanager://edge-nodes/alerts',
    defaultProjectName: 'edge-gateway',
    defaultLocationUri: 'ssh://nm105/etc/dae',
    defaultTags: ['nm105', 'alert', 'netops'],
  },
  {
    id: 'adapter-webhook-manual',
    name: '手工录入 / Webhook JSON 载荷',
    kind: 'webhook',
    description: '接收外部脚本投递或手工粘贴的 JSON 批量工单载荷',
    enabled: true,
    endpoint: 'webhook://local/ingest',
    defaultProjectName: 'ursi-flow',
    defaultLocationUri: 'file:///data/dev/ursi-flow',
    defaultTags: ['webhook'],
  },
]

const BASE_TIME = 1764500000000

export const INITIAL_WORK_ITEMS: TriggerWorkItem[] = [
  {
    id: 'trg-alert-nm105-01',
    externalId: 'ALERT-NM105-01',
    adapterId: 'adapter-device-alert',
    sourceKind: 'alert',
    title: 'nm105 边缘网关 dae 透明代理 DNS 偶发断流与 fallback 超时',
    rawBody: [
      '[Prometheus Alertmanager] FIRING · severity=critical',
      '实例: ssh://nm105 (10.10.0.105)',
      '服务: dae.service (eBPF transparent proxy)',
      '现象: 近 15 分钟海外 upstream DNS (tcp+udp://8.8.8.8:53) 探测连续超时 6 次，/etc/dae/config.dae 中 routing fallback 未切入备用节点。',
      '建议动作: 检查 ssh://nm105/etc/dae/config.dae 的 dns.routing 策略与内核日志，先执行 dae validate 验证再 reload。',
    ].join('\n'),
    requester: 'prometheus-edge-probe',
    priority: 'high',
    tags: ['nm105', 'dae', 'netops', 'dns'],
    projectName: 'edge-gateway',
    locationUri: 'ssh://nm105/etc/dae',
    status: 'pending',
    createdAt: BASE_TIME - 1000 * 60 * 18,
  },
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
    id: 'trg-feishu-8819',
    externalId: 'FEISHU-8819',
    adapterId: 'adapter-feishu-oncall',
    sourceKind: 'feishu',
    title: '值班群报障：研发内网拉取容器镜像走错直连出口导致超时',
    rawBody: [
      '【飞书群：基础设施值班群】@ops 报障人：王工 (研发平台组)',
      '消息原文：',
      '“今天上午 CI 节点拉取 ghcr.io 和 registry-1.docker.io 镜像全部卡死超时，怀疑 nm105 网关上的域名分流规则漏了 ghcr.io，麻烦帮忙核对一下 /etc/dae 分流表并补一条代理规则。”',
    ].join('\n'),
    requester: 'feishu:王工(研发平台组)',
    priority: 'medium',
    tags: ['feishu', 'nm105', 'dae', 'container-registry'],
    projectName: 'edge-gateway',
    locationUri: 'ssh://nm105/etc/dae',
    status: 'pending',
    createdAt: BASE_TIME - 1000 * 60 * 75,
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
 * 点击「同步拉取（Sync）」时，各适配器可按批次发现的模拟增量外部工单池。
 * 这样在无外部网络依赖的本地或测试环境下，点击 Sync 也能真实拉出增量工单并验证去重。
 */
export const ADAPTER_SYNC_FEED_POOL: Array<Omit<TriggerWorkItem, 'id' | 'status' | 'createdAt'>> = [
  {
    externalId: 'ALERT-NM105-02',
    adapterId: 'adapter-device-alert',
    sourceKind: 'alert',
    title: 'nm105 节点 /var/log/journal 磁盘占用超过 85% 水位告警',
    rawBody: [
      '[Prometheus Alertmanager] FIRING · severity=warning',
      '实例: ssh://nm105 (/var/log)',
      '详情: journald 日志目录已占用 6.8GB (87%)，请核查是否有高频报错刷屏并执行 journalctl --vacuum-size=1G。',
    ].join('\n'),
    requester: 'prometheus-node-exporter',
    priority: 'medium',
    tags: ['nm105', 'disk-usage', 'journald', 'netops'],
    projectName: 'edge-gateway',
    locationUri: 'ssh://nm105/var/log',
  },
  {
    externalId: 'FEISHU-8825',
    adapterId: 'adapter-feishu-oncall',
    sourceKind: 'feishu',
    title: '值班群变更申请：为新入网测试机 10.10.0.218 开通直连白名单',
    rawBody: [
      '【飞书群：基础设施值班群】@ops 申请人：李工 (测试部)',
      '消息原文：',
      '“测试机 10.10.0.218 需要跑国内外双栈延迟基线对比，请帮忙在 nm105 的 dae 规则里把源 IP 10.10.0.218 临时切为 must_direct。”',
    ].join('\n'),
    requester: 'feishu:李工(测试部)',
    priority: 'low',
    tags: ['feishu', 'nm105', 'dae', 'acl'],
    projectName: 'edge-gateway',
    locationUri: 'ssh://nm105/etc/dae',
  },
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
    `- **发起人 / 告警源**: ${item.requester}`,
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
 * 解析粘贴的 Webhook JSON 载荷（支持单对象或数组）。
 */
export function parseWebhookJsonPayload(
  rawJson: string,
  fallbackAdapterId = 'adapter-webhook-manual',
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
    const sourceKindRaw = typeof obj.sourceKind === 'string' ? obj.sourceKind : 'webhook'
    const sourceKind: TriggerSourceKind =
      sourceKindRaw === 'github' ||
      sourceKindRaw === 'feishu' ||
      sourceKindRaw === 'alert' ||
      sourceKindRaw === 'webhook'
        ? sourceKindRaw
        : 'webhook'

    const tags = Array.isArray(obj.tags)
      ? obj.tags.map((t) => String(t).trim()).filter(Boolean)
      : typeof obj.tags === 'string'
        ? obj.tags
            .split(/[,，\s]+/)
            .map((t) => t.trim())
            .filter(Boolean)
        : ['webhook']

    results.push({
      externalId:
        typeof obj.externalId === 'string' && obj.externalId.trim()
          ? obj.externalId.trim()
          : `WH-${Math.floor(1000 + Math.random() * 9000)}`,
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
          : 'webhook-client',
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
