import { ToolBridgeError, type AgentMessageStub, type SvgArtifactListener, type SvgArtifactVersion } from './types.ts'

/**
 * 对话历史中旧版本 SVG 的归档占位：
 * 按消息流自统计每个图形在对话中出现的最大版本号，只保留最近 N 个版本的工具结果全文，
 * 更早的替换为归档摘要，避免多轮修改时上下文被历史全文填充。
 * 纯函数、不依赖图形库实例，Worker 与主线程两条运行路径行为一致。
 */
export function archiveSvgToolResults<T extends AgentMessageStub>(
  messages: T[],
  keepLastVersions: number,
): T[] {
  const maxVersionByArtifact = new Map<string, number>()
  for (const msg of messages) {
    if (msg.role !== 'toolResult' || msg.toolName !== 'present_svg') continue
    try {
      const parsed = JSON.parse(msg.content) as { ok?: boolean; artifactId?: string; version?: number }
      if (parsed.ok !== true || typeof parsed.artifactId !== 'string' || typeof parsed.version !== 'number') continue
      const current = maxVersionByArtifact.get(parsed.artifactId) ?? parsed.version
      maxVersionByArtifact.set(parsed.artifactId, Math.max(current, parsed.version))
    } catch {
      /* 非 JSON 内容不处理 */
    }
  }

  return messages.map((msg) => {
    if (msg.role !== 'toolResult' || msg.toolName !== 'present_svg') return msg
    let parsed: { ok?: boolean; artifactId?: string; version?: number }
    try {
      parsed = JSON.parse(msg.content) as typeof parsed
    } catch {
      return msg
    }
    if (parsed.ok !== true || typeof parsed.artifactId !== 'string' || typeof parsed.version !== 'number') {
      return msg
    }
    const maxVersion = maxVersionByArtifact.get(parsed.artifactId) ?? parsed.version
    const cutoff = maxVersion - keepLastVersions
    if (parsed.version > cutoff) return msg
    return {
      ...msg,
      content: `[已归档] ${parsed.artifactId} v${parsed.version} 的 SVG 全文已从上下文移除；该图形最新为 v${maxVersion}，最新全文见对应工具结果，需要时可重新调用 present_svg。`,
    }
  })
}

/**
 * 助手产出的 SVG 图形版本库：
 * - 同一 id 的重复调用视为同一图形的新版本，不同 id 各自独立成图；
 * - 保留全部历史版本供用户回看与对比；
 * - 作为 context store 存在于主线程，消息流中只出现图形的紧凑引用；
 * - 按上限裁剪历史版本（保留最新），避免长会话内存无界增长；
 * - 归档旧版本不影响展示：界面从版本库取图，模型侧只保留最近版本全文。
 */
export class SvgGallery {
  private artifacts = new Map<string, SvgArtifactVersion[]>()
  private listeners = new Set<SvgArtifactListener>()

  constructor(private readonly maxVersionsPerArtifact = 20) {}

  /** 记录一个新版本，返回该图形的版本总数。 */
  add(version: SvgArtifactVersion): number {
    const history = this.artifacts.get(version.artifactId) ?? []
    const existing = history.findIndex((v) => v.version === version.version)
    if (existing >= 0) {
      history[existing] = version
    } else {
      history.push(version)
      history.sort((a, b) => a.version - b.version)
    }
    while (history.length > this.maxVersionsPerArtifact) {
      history.shift()
    }
    this.artifacts.set(version.artifactId, history)
    for (const listener of this.listeners) {
      listener(version)
    }
    return history.length
  }

  /** 列出图形清单与各自最新版本号，供界面与恢复会话使用。 */
  list(): Array<{ artifactId: string; latestVersion: number; count: number }> {
    return Array.from(this.artifacts.entries()).map(([artifactId, history]) => ({
      artifactId,
      latestVersion: history[history.length - 1].version,
      count: history.length,
    }))
  }

  get(artifactId: string): SvgArtifactVersion[] {
    return this.artifacts.get(artifactId) ?? []
  }

  latest(artifactId: string): SvgArtifactVersion | undefined {
    const history = this.artifacts.get(artifactId)
    return history?.[history.length - 1]
  }

  subscribe(listener: SvgArtifactListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  clear(): void {
    this.artifacts.clear()
  }
}

/** 供本工具使用的共享单例，主线程与测试各自持有。 */
export function createSvgGallery(maxVersionsPerArtifact?: number): SvgGallery {
  return new SvgGallery(maxVersionsPerArtifact)
}

const SVG_ROOT_LOCAL = 'svg'

/** 解析并校验 SVG 源码，返回规范化后的尺寸视图与提取出的根属性。 */
export function validateSvg(raw: string): {
  width: number | null
  height: number | null
} {
  const doc = new DOMParser().parseFromString(raw, 'image/svg+xml')
  const err = doc.querySelector('parsererror')
  if (err) {
    throw new ToolBridgeError('INVALID_SVG', `SVG 解析失败: ${err.textContent?.trim() ?? 'XML 语法错误'}`)
  }
  const root = doc.documentElement
  if (!root || root.localName !== SVG_ROOT_LOCAL || root.namespaceURI !== 'http://www.w3.org/2000/svg') {
    throw new ToolBridgeError('INVALID_SVG', '根元素必须是 svg 且位于 SVG 命名空间')
  }

  return {
    width: parseSvgLength(root.getAttribute('width')),
    height: parseSvgLength(root.getAttribute('height')),
  }
}

/** 接受 px/pt 等长度或纯数字，百分比等无法确定的尺寸返回 null，由渲染端给默认尺寸。 */
function parseSvgLength(value: string | null): number | null {
  if (!value) return null
  const m = value.trim().match(/^(\d+(?:\.\d+)?)(px)?$/)
  return m ? Number(m[1]) : null
}

export function sanitizeSvgId(raw: unknown): string {
  const str = typeof raw === 'string' ? raw.trim().slice(0, 64) : ''
  const cleaned = str.replace(/[^a-zA-Z0-9_-]/g, '-')
  if (cleaned && cleaned !== '-'.repeat(cleaned.length)) {
    return cleaned
  }
  throw new ToolBridgeError(
    'INVALID_ARGS',
    `id 必须由字母、数字、下划线或中划线组成: ${String(raw).slice(0, 40)}`,
  )
}

export function sanitizeSvgTitle(raw: unknown): string | undefined {
  const str = typeof raw === 'string' ? raw.trim().slice(0, 200) : ''
  return str || undefined
}

/** 为新图形生成默认 id：svg-1、svg-2、…… 实例内自增，不依赖全局状态。 */
export function createSvgIdGenerator(): () => string {
  let seq = 0
  return () => {
    seq += 1
    return `svg-${seq}`
  }
}
