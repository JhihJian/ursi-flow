import { execFile } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  buildSyntheticDiff,
  countDiffStats,
  filterAndRankCatalog,
  isIndexPath,
  lintEntry,
  normalizeEntryPath,
  parseEntryContent,
  searchHeadSnippets,
  sliceDocBySection,
  splitDocSpec,
  summarizeSections,
} from './frontmatter.ts'
import type {
  KbCatalogItem,
  KbCatalogQuery,
  KbChangeStatus,
  KbCommitRecord,
  KbDocItem,
  KbEntryDetail,
  KbLintIssue,
  KbOverviewResponse,
  KbPendingChange,
  KbSearchSnippet,
  KbTagStat,
} from './types.ts'

const execFileAsync = promisify(execFile)

/**
 * 知识库根目录自动生成的 AGENTS.md 维护规范：
 * 主流 Agent 在本目录工作时会自动读取该文件，遵循双体裁结构、门禁限制与 Git 读写隔离约定。
 */
export const KB_AGENTS_MD = `# 知识库维护规范（AGENTS.md）

本目录是由 \`kb-web\` 可视化托管的 Git / GitHub 结构化 Markdown 知识库。所有在本目录创建、修改或整理知识文档的 Agent 必须遵守以下规范。

## 1. Git / GitHub 协作铁律（PR 驱动）

- **严禁直接向 \`main\` 分支提交或推送**：\`main\` 分支代表已验收的正式知识真源（\`Router Agent\` 只读 \`main\` 的 \`HEAD\`）。
- **标准提交流程（绑定了 GitHub 远端时）**：
  1. 从最新 \`main\` 拉出独立特性分支（例如 \`git checkout -b kb/lan-services\`）；
  2. 在分支内创建、修改或整理 \`.md\` 文档，并自检满足下方双体裁与门禁限制；
  3. 在特性分支执行 \`git add\` / \`git commit\`，推送并使用 \`gh pr create\` 创建 Pull Request，等待人工在 \`kb-web\`（或 GitHub）审阅并合并；
  4. 合并后切换回干净的 \`main\` 分支。
- **纯本地未绑定远端时**：只写工作区（Working Tree），**严禁执行 \`git add\` 或 \`git commit\`**，留给人工在 \`kb-web\` 审阅 Approve 入库。

## 2. 双体裁知识模型与门禁限制

知识库采用「专题总纲 + 体系长文 + 原子词条」的分层结构（支持任意多级子目录）：

1. **专题总纲（\`<dir>/INDEX.md\`）**：每个专题目录的入口地图，说明顶层原则、整体架构与各篇阅读路由，\`kind\` 设为 \`article\`。
2. **体系长文（\`kind: article\`）**：承载慢变量（原理、架构边界、设计取舍）。不限全文总行数，但正文（围栏代码块之外）**必须至少包含 1 个 \`## \` 二级标题**，且**单个 \`## \` 章节不超过 200 行**。
3. **原子词条（\`kind: card\`，默认）**：承载快变量（设备参数、标准命令、单点排障避坑）。**整文件总行数不得超过 150 行**。

### 必填 YAML Frontmatter

每篇知识文档顶部必须包含合法的 YAML Frontmatter：

\`\`\`yaml
---
kind: card # 可选：card（默认，原子词条）| article（体系长文）
title: 简明单行标题
when: 什么时候需要读这篇文档（供 Router Agent 判断召回的触发条件）
tags: [project:ursi-flow, role:netops]
---
\`\`\`

- \`title\`：非空单行文本。
- \`when\`：非空文本，清楚说明适用场景或问题特征。
- \`tags\`：至少包含 1 个非空标签。
- 正文：非空。

## 3. 写入与整理（Tidy）工作流

- **先读后写**：新增文档前先查看对应目录的 \`INDEX.md\` 与现有文件，避免重复建卡或内容冲突。
- **快慢分离**：多张零散 \`card\` 沉淀出共性规律或架构边界时，将其归纳升华进目录 \`INDEX.md\` 或 \`kind: article\` 长文的对应 \`## \` 章节，并清理已被覆盖的临时碎词条；高频变动的参数、命令与坑点保留为精悍的 \`card\`。
- **保留元文件**：根目录 \`AGENTS.md\`、\`README.md\` 与 \`.\` 开头的隐藏目录（如 \`.github/\`）不作为知识条目参与检索、门禁或入库。
`

export class KbRepoError extends Error {
  readonly status: number
  readonly code: 'bad_request' | 'not_found' | 'conflict' | 'lint_failed' | 'internal'
  readonly issues?: KbLintIssue[]

  constructor(
    status: number,
    code: KbRepoError['code'],
    message: string,
    issues?: KbLintIssue[],
  ) {
    super(message)
    this.status = status
    this.code = code
    this.issues = issues
  }
}

async function runGit(
  rootDir: string,
  args: string[],
  opts?: { allowExitCodes?: number[] },
): Promise<{ stdout: string; stderr: string; code: number }> {
  try {
    const { stdout, stderr } = await execFileAsync(
      'git',
      ['-C', rootDir, '-c', 'core.quotepath=false', ...args],
      { maxBuffer: 16 * 1024 * 1024 },
    )
    return { stdout, stderr, code: 0 }
  } catch (err: unknown) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string; message?: string }
    const numericCode = typeof e.code === 'number' ? e.code : 1
    if (opts?.allowExitCodes?.includes(numericCode)) {
      return {
        stdout: typeof e.stdout === 'string' ? e.stdout : '',
        stderr: typeof e.stderr === 'string' ? e.stderr : '',
        code: numericCode,
      }
    }
    throw new KbRepoError(
      500,
      'internal',
      `Git 命令失败 (git ${args[0] ?? ''}): ${(e.stderr || e.message || '').trim()}`,
    )
  }
}

function resolveSafeWorkingFile(rootDir: string, rawRelPath: string): {
  relPath: string
  absPath: string
} {
  const checked = normalizeEntryPath(rawRelPath)
  if (!checked.ok) {
    throw new KbRepoError(400, 'bad_request', checked.message)
  }
  const realRoot = realpathSync(rootDir)
  const absPath = path.resolve(realRoot, checked.path)
  if (absPath !== realRoot && !absPath.startsWith(`${realRoot}${path.sep}`)) {
    throw new KbRepoError(400, 'bad_request', '文档路径超出知识库根目录')
  }

  const relSegments = checked.path.split('/')
  let cursor = realRoot
  for (const seg of relSegments) {
    cursor = path.join(cursor, seg)
    if (existsSync(cursor)) {
      const st = lstatSync(cursor)
      if (st.isSymbolicLink()) {
        throw new KbRepoError(400, 'bad_request', `禁止通过符号链接读写文档: "${checked.path}"`)
      }
    }
  }

  return { relPath: checked.path, absPath }
}

function pruneEmptyParents(rootDir: string, startDir: string): void {
  const realRoot = realpathSync(rootDir)
  let current = path.resolve(startDir)
  while (current !== realRoot && current.startsWith(`${realRoot}${path.sep}`)) {
    try {
      const entries = readdirSync(current)
      if (entries.length > 0) break
      rmdirSync(current)
      current = path.dirname(current)
    } catch {
      break
    }
  }
}

interface HeadCacheSnapshot {
  rootDir: string
  headSha: string
  docs: KbDocItem[]
  byPath: Map<string, KbDocItem>
  allTags: KbTagStat[]
}

export class KbRepository {
  private initializedRoots = new Set<string>()
  private headCache: HeadCacheSnapshot | null = null
  private writeChain: Promise<unknown> = Promise.resolve()

  private serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(fn, fn)
    this.writeChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  async ensureRepo(rootDir: string): Promise<string> {
    mkdirSync(rootDir, { recursive: true })
    const realRoot = realpathSync(rootDir)
    const gitDir = path.join(realRoot, '.git')
    if (!existsSync(gitDir)) {
      await runGit(realRoot, ['init', '-q'])
      this.initializedRoots.delete(realRoot)
    }
    if (!this.initializedRoots.has(realRoot)) {
      const nameRes = await runGit(realRoot, ['config', '--get', 'user.name'], {
        allowExitCodes: [1],
      })
      if (!nameRes.stdout.trim()) {
        await runGit(realRoot, ['config', 'user.name', 'kb-web'])
      }
      const emailRes = await runGit(realRoot, ['config', '--get', 'user.email'], {
        allowExitCodes: [1],
      })
      if (!emailRes.stdout.trim()) {
        await runGit(realRoot, ['config', 'user.email', 'kb-web@ursi.local'])
      }
      const agentsMdPath = path.join(realRoot, 'AGENTS.md')
      if (!existsSync(agentsMdPath)) {
        writeFileSync(agentsMdPath, KB_AGENTS_MD, 'utf8')
      }
      this.initializedRoots.add(realRoot)
    }
    return realRoot
  }

  async getHeadSha(rootDir: string): Promise<string | null> {
    const realRoot = await this.ensureRepo(rootDir)
    const res = await runGit(realRoot, ['rev-parse', '--verify', 'HEAD'], {
      allowExitCodes: [1, 128],
    })
    if (res.code !== 0) return null
    const sha = res.stdout.trim()
    return sha || null
  }

  invalidateCache(): void {
    this.headCache = null
  }

  async cloneFromRemote(remoteUrl: string, targetDir: string): Promise<string> {
    const cleanUrl = remoteUrl.trim()
    if (!cleanUrl || /[\r\n\0]/.test(cleanUrl)) {
      throw new KbRepoError(400, 'bad_request', 'Git 仓库地址不合法')
    }
    const resolvedTarget = path.resolve(targetDir)
    let shouldClone = true
    if (existsSync(resolvedTarget)) {
      const entries = readdirSync(resolvedTarget)
      const hasGit = existsSync(path.join(resolvedTarget, '.git'))
      if (!hasGit && entries.length > 0) {
        throw new KbRepoError(409, 'conflict', `目标目录非空且不是 Git 仓库: "${resolvedTarget}"`)
      }
      if (hasGit) {
        const originRes = await runGit(resolvedTarget, ['remote', 'get-url', 'origin'], {
          allowExitCodes: [2, 128],
        })
        const existingOrigin = originRes.code === 0 ? originRes.stdout.trim() : ''
        if (existingOrigin === cleanUrl) {
          shouldClone = false
        } else if (existingOrigin) {
          throw new KbRepoError(
            409,
            'conflict',
            `目标目录已绑定其他 Git 远端 (${existingOrigin})，请更换新目录`,
          )
        } else {
          const headCheck = await runGit(resolvedTarget, ['rev-parse', '--verify', 'HEAD'], {
            allowExitCodes: [1, 128],
          })
          const nonMeta = entries.filter((e) => e !== '.git' && e !== 'AGENTS.md')
          if (headCheck.code === 0 || nonMeta.length > 0) {
            throw new KbRepoError(
              409,
              'conflict',
              '目标目录已有本地提交或知识文件，请更换新目录或使用「绑定 origin」',
            )
          }
          // 仅是 kb-web 自动初始化的空仓：清理后执行真正的 git clone
          rmSync(resolvedTarget, { recursive: true, force: true })
          mkdirSync(path.dirname(resolvedTarget), { recursive: true })
        }
      }
    } else {
      mkdirSync(path.dirname(resolvedTarget), { recursive: true })
    }

    if (shouldClone && !existsSync(path.join(resolvedTarget, '.git'))) {
      try {
        await execFileAsync('git', ['clone', cleanUrl, resolvedTarget], {
          maxBuffer: 16 * 1024 * 1024,
        })
      } catch (err: unknown) {
        const e = err as { stderr?: string; message?: string }
        throw new KbRepoError(
          400,
          'bad_request',
          `克隆仓库失败：${(e.stderr || e.message || '').trim()}`,
        )
      }
    }

    this.headCache = null
    this.initializedRoots.delete(resolvedTarget)
    return this.ensureRepo(resolvedTarget)
  }

  async bindRemote(rootDir: string, remoteUrl: string): Promise<{ remoteUrl: string }> {
    const cleanUrl = remoteUrl.trim()
    if (!cleanUrl || /[\r\n\0]/.test(cleanUrl)) {
      throw new KbRepoError(400, 'bad_request', 'Git 远端地址不合法')
    }
    const realRoot = await this.ensureRepo(rootDir)
    const existing = await runGit(realRoot, ['remote', 'get-url', 'origin'], {
      allowExitCodes: [2, 128],
    })
    if (existing.code === 0) {
      await runGit(realRoot, ['remote', 'set-url', 'origin', cleanUrl])
    } else {
      await runGit(realRoot, ['remote', 'add', 'origin', cleanUrl])
    }
    return { remoteUrl: cleanUrl }
  }

  async pullMain(rootDir: string): Promise<{ headSha: string | null; output: string }> {
    const realRoot = await this.ensureRepo(rootDir)
    const remoteRes = await runGit(realRoot, ['remote', 'get-url', 'origin'], {
      allowExitCodes: [2, 128],
    })
    if (remoteRes.code !== 0 || !remoteRes.stdout.trim()) {
      throw new KbRepoError(400, 'bad_request', '当前知识库尚未绑定 origin 远端仓库')
    }
    const pullRes = await runGit(realRoot, ['pull', '--ff-only'])
    this.headCache = null
    const headSha = await this.getHeadSha(realRoot)
    return { headSha, output: pullRes.stdout.trim() || 'Already up to date.' }
  }

  async getGitRemoteInfo(rootDir: string): Promise<{
    hasOrigin: boolean
    remoteUrl: string | null
    branch: string | null
    ahead: number
    behind: number
  }> {
    const realRoot = await this.ensureRepo(rootDir)
    const [remoteRes, branchRes] = await Promise.all([
      runGit(realRoot, ['remote', 'get-url', 'origin'], { allowExitCodes: [2, 128] }),
      runGit(realRoot, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowExitCodes: [128] }),
    ])
    const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() || null : null
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null
    let ahead = 0
    let behind = 0
    if (remoteUrl && branch) {
      const counts = await runGit(
        realRoot,
        ['rev-list', '--left-right', '--count', `HEAD...@{upstream}`],
        { allowExitCodes: [128] },
      )
      if (counts.code === 0) {
        const [a, b] = counts.stdout.trim().split(/\s+/).map((n) => Number(n) || 0)
        ahead = a ?? 0
        behind = b ?? 0
      }
    }
    return {
      hasOrigin: Boolean(remoteUrl),
      remoteUrl,
      branch,
      ahead,
      behind,
    }
  }

  async loadHeadSnapshot(rootDir: string): Promise<{
    headSha: string | null
    docs: KbDocItem[]
    byPath: Map<string, KbDocItem>
    allTags: KbTagStat[]
  }> {
    const realRoot = await this.ensureRepo(rootDir)
    const headSha = await this.getHeadSha(realRoot)
    if (!headSha) {
      return { headSha: null, docs: [], byPath: new Map(), allTags: [] }
    }

    if (
      this.headCache &&
      this.headCache.rootDir === realRoot &&
      this.headCache.headSha === headSha
    ) {
      return this.headCache
    }

    const lsTree = await runGit(realRoot, ['ls-tree', '-r', '-z', '--name-only', headSha])
    const mdPaths = lsTree.stdout
      .split('\0')
      .filter((p) => p.length > 0 && p.toLowerCase().endsWith('.md'))
      .filter((p) => normalizeEntryPath(p).ok)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))

    const docs: KbDocItem[] = []
    const byPath = new Map<string, KbDocItem>()
    const tagCounts = new Map<string, number>()

    await Promise.all(
      mdPaths.map(async (relPath) => {
        const blob = await runGit(realRoot, ['show', `${headSha}:${relPath}`], {
          allowExitCodes: [128],
        })
        if (blob.code !== 0) return
        const parsed = parseEntryContent(blob.stdout)
        const doc: KbDocItem = {
          path: relPath,
          kind: parsed.kind,
          isIndex: isIndexPath(relPath),
          title: parsed.title || relPath,
          when: parsed.when,
          tags: parsed.tags,
          body: parsed.body,
          raw: parsed.raw,
          lineCount: parsed.lineCount,
          sections: summarizeSections(parsed.sections),
        }
        byPath.set(relPath, doc)
      }),
    )

    for (const relPath of mdPaths) {
      const doc = byPath.get(relPath)
      if (!doc) continue
      docs.push(doc)
      for (const tag of doc.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1)
      }
    }

    const allTags: KbTagStat[] = [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))

    const snapshot: HeadCacheSnapshot = {
      rootDir: realRoot,
      headSha,
      docs,
      byPath,
      allTags,
    }
    this.headCache = snapshot
    return snapshot
  }

  /**
   * Router Agent 极简单一检索接口抽象：
   * 只读 Git HEAD，传入自由查询词 query，一次性返回相关性最高的词条或长文章节切片。
   */
  async searchSnippets(
    rootDir: string,
    query: string,
    limit = 6,
  ): Promise<{ headSha: string | null; query: string; total: number; snippets: KbSearchSnippet[] }> {
    const snap = await this.loadHeadSnapshot(rootDir)
    const snippets = searchHeadSnippets(snap.docs, query, limit)
    return {
      headSha: snap.headSha,
      query,
      total: snippets.length,
      snippets,
    }
  }

  /**
   * Router Agent 专用：查询 `Git HEAD` 目录（含 `kind`、`isIndex` 与长文章节大纲 `sections`）。
   */
  async queryCatalog(
    rootDir: string,
    query: KbCatalogQuery = {},
  ): Promise<{ headSha: string | null; total: number; entries: KbCatalogItem[] }> {
    const snap = await this.loadHeadSnapshot(rootDir)
    const entries = filterAndRankCatalog(snap.docs, query)
    return {
      headSha: snap.headSha,
      total: entries.length,
      entries,
    }
  }

  /**
   * Router Agent 专用：读取 `Git HEAD` 全文或 `path#章节名` 精确切片。
   */
  async readHeadDocs(
    rootDir: string,
    rawSpecs: string[],
  ): Promise<{ headSha: string | null; docs: KbDocItem[]; missing: string[] }> {
    const snap = await this.loadHeadSnapshot(rootDir)
    const docs: KbDocItem[] = []
    const missing: string[] = []
    const seen = new Set<string>()

    for (const rawSpec of rawSpecs) {
      const { pathPart, sectionRef } = splitDocSpec(rawSpec)
      const checked = normalizeEntryPath(pathPart)
      if (!checked.ok) {
        missing.push(rawSpec)
        continue
      }
      const dedupeKey = sectionRef ? `${checked.path}#${sectionRef}` : checked.path
      if (seen.has(dedupeKey)) continue
      seen.add(dedupeKey)

      const found = snap.byPath.get(checked.path)
      if (!found) {
        missing.push(dedupeKey)
        continue
      }

      if (!sectionRef) {
        docs.push({
          ...found,
          requestedRef: checked.path,
          slicedSection: null,
        })
      } else {
        const sliced = sliceDocBySection(found, sectionRef)
        if (!sliced) {
          missing.push(dedupeKey)
        } else {
          docs.push({
            ...sliced,
            requestedRef: dedupeKey,
          })
        }
      }
    }

    return { headSha: snap.headSha, docs, missing }
  }

  async listPendingChanges(rootDir: string): Promise<KbPendingChange[]> {
    const realRoot = await this.ensureRepo(rootDir)
    const headSnap = await this.loadHeadSnapshot(realRoot)
    const st = await runGit(realRoot, ['status', '--porcelain=v1', '-z', '-uall'])

    const tokens = st.stdout.split('\0')
    const changeMap = new Map<string, KbChangeStatus>()

    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i]!
      if (entry.length < 4) continue
      const xy = entry.slice(0, 2)
      const pathPart = entry.slice(3)

      if (xy.includes('R') || xy.includes('C')) {
        const oldPath = tokens[i + 1] ?? ''
        i++
        if (normalizeEntryPath(pathPart).ok) {
          changeMap.set(pathPart, headSnap.byPath.has(pathPart) ? 'M' : 'A')
        }
        if (
          xy.includes('R') &&
          oldPath &&
          normalizeEntryPath(oldPath).ok &&
          !existsSync(path.join(realRoot, oldPath))
        ) {
          if (headSnap.byPath.has(oldPath)) {
            changeMap.set(oldPath, 'D')
          }
        }
        continue
      }

      if (!normalizeEntryPath(pathPart).ok) continue

      const abs = path.join(realRoot, pathPart)
      const inHead = headSnap.byPath.has(pathPart)
      const onDisk = existsSync(abs)

      if (!onDisk && inHead) {
        changeMap.set(pathPart, 'D')
      } else if (onDisk && !inHead) {
        changeMap.set(pathPart, 'A')
      } else if (onDisk && inHead) {
        const headRaw = headSnap.byPath.get(pathPart)!.raw
        const diskRaw = readFileSync(abs, 'utf8').replace(/\r\n/g, '\n')
        if (diskRaw !== headRaw || xy.trim().length > 0) {
          changeMap.set(pathPart, 'M')
        }
      }
    }

    const sortedPaths = [...changeMap.keys()].sort((a, b) =>
      a.localeCompare(b, undefined, { numeric: true }),
    )
    const out: KbPendingChange[] = []

    for (const relPath of sortedPaths) {
      const status = changeMap.get(relPath)!
      const headDoc = headSnap.byPath.get(relPath) ?? null

      if (status === 'D') {
        const syn = buildSyntheticDiff(relPath, headDoc?.raw ?? '', null)
        out.push({
          path: relPath,
          kind: headDoc?.kind ?? 'card',
          isIndex: isIndexPath(relPath),
          status: 'D',
          title: headDoc?.title ?? relPath,
          when: headDoc?.when ?? '',
          tags: headDoc?.tags ?? [],
          lineCount: 0,
          sections: [],
          addedLines: 0,
          removedLines: syn.removedLines,
          lintIssues: [],
        })
        continue
      }

      const { absPath } = resolveSafeWorkingFile(realRoot, relPath)
      const raw = readFileSync(absPath, 'utf8')
      const { parsed, issues } = lintEntry(relPath, raw)

      let addedLines = 0
      let removedLines = 0
      if (status === 'A' || !headSnap.headSha) {
        const syn = buildSyntheticDiff(relPath, null, parsed.raw)
        addedLines = syn.addedLines
      } else {
        const diffRes = await runGit(realRoot, ['diff', 'HEAD', '--', relPath])
        const stats = countDiffStats(diffRes.stdout)
        addedLines = stats.addedLines
        removedLines = stats.removedLines
      }

      out.push({
        path: relPath,
        kind: parsed.kind,
        isIndex: isIndexPath(relPath),
        status,
        title: parsed.title || relPath,
        when: parsed.when,
        tags: parsed.tags,
        lineCount: parsed.lineCount,
        sections: summarizeSections(parsed.sections),
        addedLines,
        removedLines,
        lintIssues: issues,
      })
    }

    return out
  }

  async getOverview(kbHome: string, rootDir: string): Promise<KbOverviewResponse> {
    const realRoot = await this.ensureRepo(rootDir)
    const [headSnap, pendingChanges] = await Promise.all([
      this.loadHeadSnapshot(realRoot),
      this.listPendingChanges(realRoot),
    ])

    const headEntries: KbCatalogItem[] = headSnap.docs.map((d) => ({
      path: d.path,
      kind: d.kind,
      isIndex: d.isIndex,
      title: d.title,
      when: d.when,
      tags: d.tags,
      lineCount: d.lineCount,
      sections: d.sections,
    }))

    return {
      kbHome,
      rootDir: realRoot,
      headSha: headSnap.headSha,
      headEntries,
      pendingChanges,
      allTags: headSnap.allTags,
    }
  }

  async getEntryDetail(rootDir: string, rawRelPath: string): Promise<KbEntryDetail> {
    const realRoot = await this.ensureRepo(rootDir)
    const checked = normalizeEntryPath(rawRelPath)
    if (!checked.ok) {
      throw new KbRepoError(400, 'bad_request', checked.message)
    }
    const relPath = checked.path
    const headSnap = await this.loadHeadSnapshot(realRoot)
    const headDoc = headSnap.byPath.get(relPath) ?? null

    const absCandidate = path.resolve(realRoot, relPath)
    const existsOnDisk = existsSync(absCandidate)

    if (!headDoc && !existsOnDisk) {
      throw new KbRepoError(404, 'not_found', `文档不存在: "${relPath}"`)
    }

    let working: KbEntryDetail['working'] = null

    if (!existsOnDisk && headDoc) {
      const syn = buildSyntheticDiff(relPath, headDoc.raw, null)
      working = {
        status: 'D',
        kind: headDoc.kind,
        isIndex: isIndexPath(relPath),
        raw: '',
        title: headDoc.title,
        when: headDoc.when,
        tags: headDoc.tags,
        body: '',
        lineCount: 0,
        sections: [],
        addedLines: 0,
        removedLines: syn.removedLines,
        diff: syn.diff,
        lintIssues: [],
      }
    } else if (existsOnDisk) {
      const { absPath } = resolveSafeWorkingFile(realRoot, relPath)
      const diskRaw = readFileSync(absPath, 'utf8')
      const { parsed, issues } = lintEntry(relPath, diskRaw)
      const sectionSummaries = summarizeSections(parsed.sections)

      if (!headDoc) {
        const syn = buildSyntheticDiff(relPath, null, parsed.raw)
        working = {
          status: 'A',
          kind: parsed.kind,
          isIndex: isIndexPath(relPath),
          raw: parsed.raw,
          title: parsed.title || relPath,
          when: parsed.when,
          tags: parsed.tags,
          body: parsed.body,
          lineCount: parsed.lineCount,
          sections: sectionSummaries,
          addedLines: syn.addedLines,
          removedLines: 0,
          diff: syn.diff,
          lintIssues: issues,
        }
      } else if (parsed.raw !== headDoc.raw) {
        const diffRes = await runGit(realRoot, ['diff', 'HEAD', '--', relPath])
        const stats = countDiffStats(diffRes.stdout)
        working = {
          status: 'M',
          kind: parsed.kind,
          isIndex: isIndexPath(relPath),
          raw: parsed.raw,
          title: parsed.title || relPath,
          when: parsed.when,
          tags: parsed.tags,
          body: parsed.body,
          lineCount: parsed.lineCount,
          sections: sectionSummaries,
          addedLines: stats.addedLines,
          removedLines: stats.removedLines,
          diff: diffRes.stdout,
          lintIssues: issues,
        }
      }
    }

    const commits: KbCommitRecord[] = []
    if (headSnap.headSha) {
      const logRes = await runGit(realRoot, [
        'log',
        '-n',
        '10',
        '--format=%H%x1f%h%x1f%s%x1f%cI',
        '--',
        relPath,
      ])
      for (const line of logRes.stdout.split('\n')) {
        if (!line.trim()) continue
        const [sha, shortSha, subject, committedAt] = line.split('\x1f')
        if (sha && shortSha) {
          commits.push({
            sha,
            shortSha,
            subject: subject ?? '',
            committedAt: committedAt ?? '',
          })
        }
      }
    }

    return {
      path: relPath,
      inHead: Boolean(headDoc),
      head: headDoc,
      working,
      commits,
    }
  }

  async writeEntry(
    rootDir: string,
    rawRelPath: string,
    content: string,
    opts?: { commit?: boolean; message?: string },
  ): Promise<KbEntryDetail> {
    return this.serializeWrite(async () => {
      const realRoot = await this.ensureRepo(rootDir)
      const { relPath, absPath } = resolveSafeWorkingFile(realRoot, rawRelPath)

      const normalizedContent = content.replace(/\r\n/g, '\n')
      if (opts?.commit) {
        const { issues } = lintEntry(relPath, normalizedContent)
        if (issues.length > 0) {
          throw new KbRepoError(
            422,
            'lint_failed',
            `文档未通过结构门禁校验（共 ${issues.length} 项）`,
            issues,
          )
        }
      }

      mkdirSync(path.dirname(absPath), { recursive: true })
      const tmp = `${absPath}.tmp.${process.pid}.${Date.now()}`
      writeFileSync(tmp, normalizedContent, 'utf8')
      renameSync(tmp, absPath)

      if (opts?.commit) {
        await this.commitPathsInternal(realRoot, [relPath], opts.message)
      }

      return this.getEntryDetail(realRoot, relPath)
    })
  }

  async deleteEntry(
    rootDir: string,
    rawRelPath: string,
    opts?: { commit?: boolean; message?: string },
  ): Promise<{ ok: true; path: string; committed: boolean; headSha: string | null }> {
    return this.serializeWrite(async () => {
      const realRoot = await this.ensureRepo(rootDir)
      const { relPath, absPath } = resolveSafeWorkingFile(realRoot, rawRelPath)
      const headSnap = await this.loadHeadSnapshot(realRoot)
      const inHead = headSnap.byPath.has(relPath)
      const onDisk = existsSync(absPath)

      if (!inHead && !onDisk) {
        throw new KbRepoError(404, 'not_found', `文档不存在: "${relPath}"`)
      }

      if (onDisk) {
        unlinkSync(absPath)
        pruneEmptyParents(realRoot, path.dirname(absPath))
      }

      let committed = false
      if (opts?.commit && inHead) {
        await this.commitPathsInternal(
          realRoot,
          [relPath],
          opts.message || `kb: 删除 ${relPath}`,
        )
        committed = true
      }

      const headSha = await this.getHeadSha(realRoot)
      return { ok: true, path: relPath, committed, headSha }
    })
  }

  async approveChanges(
    rootDir: string,
    rawPaths: string[],
    customMessage?: string,
  ): Promise<{ ok: true; headSha: string; committedPaths: string[] }> {
    return this.serializeWrite(async () => {
      const realRoot = await this.ensureRepo(rootDir)
      if (rawPaths.length === 0) {
        throw new KbRepoError(400, 'bad_request', '请指定要 Approve 入库的文档路径')
      }

      const normalizedPaths: string[] = []
      const seen = new Set<string>()
      for (const raw of rawPaths) {
        const checked = normalizeEntryPath(raw)
        if (!checked.ok) {
          throw new KbRepoError(400, 'bad_request', checked.message)
        }
        if (!seen.has(checked.path)) {
          seen.add(checked.path)
          normalizedPaths.push(checked.path)
        }
      }

      const pending = await this.listPendingChanges(realRoot)
      const pendingByPath = new Map(pending.map((p) => [p.path, p]))

      for (const relPath of normalizedPaths) {
        const item = pendingByPath.get(relPath)
        if (!item) {
          throw new KbRepoError(409, 'conflict', `文档没有待审变更: "${relPath}"`)
        }
        if (item.status !== 'D') {
          const { absPath } = resolveSafeWorkingFile(realRoot, relPath)
          const raw = readFileSync(absPath, 'utf8')
          const { issues } = lintEntry(relPath, raw)
          if (issues.length > 0) {
            throw new KbRepoError(
              422,
              'lint_failed',
              `文档 "${relPath}" 未通过门禁校验：${issues.map((i) => i.message).join('；')}`,
              issues,
            )
          }
        }
      }

      const headSha = await this.commitPathsInternal(realRoot, normalizedPaths, customMessage)
      return { ok: true, headSha, committedPaths: normalizedPaths }
    })
  }

  async discardChanges(
    rootDir: string,
    rawRelPath: string,
  ): Promise<{ ok: true; path: string }> {
    return this.serializeWrite(async () => {
      const realRoot = await this.ensureRepo(rootDir)
      const { relPath, absPath } = resolveSafeWorkingFile(realRoot, rawRelPath)
      const headSnap = await this.loadHeadSnapshot(realRoot)
      const inHead = headSnap.byPath.has(relPath)

      if (inHead) {
        await runGit(realRoot, ['reset', '-q', 'HEAD', '--', relPath], {
          allowExitCodes: [1],
        })
        await runGit(realRoot, ['checkout', '-q', 'HEAD', '--', relPath])
      } else {
        if (headSnap.headSha) {
          await runGit(realRoot, ['rm', '-f', '--cached', '-q', '--', relPath], {
            allowExitCodes: [1, 128],
          })
        } else {
          await runGit(realRoot, ['rm', '--cached', '-q', '--', relPath], {
            allowExitCodes: [1, 128],
          })
        }
        if (existsSync(absPath)) {
          unlinkSync(absPath)
          pruneEmptyParents(realRoot, path.dirname(absPath))
        }
      }

      return { ok: true, path: relPath }
    })
  }

  private async commitPathsInternal(
    realRoot: string,
    relPaths: string[],
    customMessage?: string,
  ): Promise<string> {
    const headShaBefore = await this.getHeadSha(realRoot)

    if (!headShaBefore) {
      await runGit(realRoot, ['rm', '-r', '--cached', '-q', '--ignore-unmatch', '.'])
      await runGit(realRoot, ['add', '-A', '--', ...relPaths])
      const msg =
        customMessage?.trim() ||
        (relPaths.length === 1 ? `kb: 入库 ${relPaths[0]}` : `kb: 入库 ${relPaths.length} 篇文档`)
      await runGit(realRoot, ['commit', '-q', '-m', msg])
    } else {
      await runGit(realRoot, ['add', '-A', '--', ...relPaths])
      const diffCheck = await runGit(
        realRoot,
        ['diff', '--cached', '--quiet', 'HEAD', '--', ...relPaths],
        { allowExitCodes: [1] },
      )
      if (diffCheck.code === 0) {
        return headShaBefore
      }
      const msg =
        customMessage?.trim() ||
        (relPaths.length === 1 ? `kb: 更新 ${relPaths[0]}` : `kb: 更新 ${relPaths.length} 篇文档`)
      await runGit(realRoot, ['commit', '-q', '--only', '-m', msg, '--', ...relPaths])
    }

    this.headCache = null
    const nextSha = await this.getHeadSha(realRoot)
    if (!nextSha) {
      throw new KbRepoError(500, 'internal', 'Git 提交完成后未能读取 HEAD SHA')
    }
    return nextSha
  }
}
