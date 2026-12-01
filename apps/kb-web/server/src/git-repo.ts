import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { CardBm25Index } from './bm25.ts'
import {
  buildCardFilename,
  buildInitialNurseryCard,
  classifyCardId,
  compareCardIds,
  isIgnoredRootFile,
  lintCardSnapshot,
  NURSERY_FILENAME,
  NURSERY_ID,
  NURSERY_TITLE,
  parseCardMarkdown,
  serializeKnowledgeCard,
  serializeStructureCard,
} from './card-parser.ts'
import { CLI_INVOCATION, DEFAULT_STATE_DIR } from './config.ts'
import type {
  KbCardDetail,
  KbCardRefSummary,
  KbCardSummary,
  KbDraftPayload,
  KbDraftRecord,
  KbDraftStructurePortInput,
  KbForestNode,
  KbLintIssue,
  KbOverviewResponse,
  KbParsedCardFile,
  KbPlacementInfo,
  KbResolvedBranchPort,
  KbSearchSnippet,
} from './types.ts'

const execFileAsync = promisify(execFile)

/**
 * 根目录 AGENTS.md 的内容。它是 Agent 进入知识库后读到的第一份契约，只说明三件事：
 * 用哪几条命令、什么值得写、门禁是什么。内容随代码版本变化，由 syncAgentsMd 保持与库内文件一致。
 */
export function buildKbAgentsMd(cli: string): string {
  return `# 卡片盒知识库维护规范（AGENTS.md）

本目录是 kb-web 托管的扁平 Markdown 卡片盒。Agent 不直接读写本目录的文件，一律经 CLI 操作：检索与读取只看已确认基线（Git HEAD），写入只提交草稿，由人工在把关台确认后入盒。

## 1. 三条命令

- \`${cli} search <查询词> [--limit n]\`：按标题、检索钩子与正文做 BM25 检索。每条命中返回卡片全文、同源续卡、结构定位与一行入港原因、前序参考与后继被引。一两个聚焦查询足够，先搜再写。
- \`${cli} show <编号>\`：读取单张卡片（如 42、42a、S3）及其前后文。沿前序参考与后继被引顺藤摸瓜用这条。
- \`${cli} propose\`：提交知识卡草稿。缺省落到苗圃 S0，归位由人在把关台完成。

## 2. 什么值得写成一张卡

- 已被测试、评审、复现或部署验证过的修复不变式与排障结论。
- 失败的尝试，且失败原因本身可复用。
- 确认过的约定、模块边界与实现陷阱。
- 能指导后续决策的设计取舍。

不写密钥、补丁原文、提交号、日志与他人源码，也不写能从当前文件和 Git 历史直接查到的事实。

## 3. 篇幅与门禁

- 标题不超过 9 字。正文 150 到 350 字，自包含，不分章节。最多内嵌 1 个 svg 图，图不计入字数。
- \`--refs\` 列出写作本卡时实际读过的卡片编号，必须真实存在。
- 同一论点超出 350 字时提交续卡：\`${cli} propose --twin-of <主卡编号>\`。
- 提交后 CLI 立即返回门禁结果。有问题时草稿保留在队列里，人在确认入盒前必须修好。
`
}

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
      { maxBuffer: 32 * 1024 * 1024 },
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

/**
 * 解析 POSIX / PAX tar 归档字节流：
 * 单次 `git archive --format=tar HEAD` 即可在 1 个子进程内流式读取上千张 UTF-8 中文命名卡片，
 * 避免逐文件 `git show` 造成的 O(N) 进程派生开销。
 */
export function extractTarFiles(tarBuf: Buffer): Array<{ path: string; content: string }> {
  const files: Array<{ path: string; content: string }> = []
  let offset = 0
  let nextPaxPath: string | null = null

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const sizeRaw = header
      .subarray(124, 136)
      .toString('ascii')
      .replace(/\0.*$/, '')
      .trim()
    const size = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0
    const typeFlag = header[156]!
    const dataStart = offset + 512
    const dataEnd = dataStart + size
    const paddedSize = Math.ceil(size / 512) * 512

    if (typeFlag === 0x78 /* 'x' PAX 扩展头 */) {
      const paxRaw = tarBuf.subarray(dataStart, dataEnd).toString('utf8')
      let cursor = 0
      while (cursor < paxRaw.length) {
        const spaceIdx = paxRaw.indexOf(' ', cursor)
        if (spaceIdx === -1) break
        const recLen = Number.parseInt(paxRaw.slice(cursor, spaceIdx), 10)
        if (!Number.isFinite(recLen) || recLen <= 0) break
        const recBytes = Buffer.from(paxRaw.slice(cursor), 'utf8').subarray(0, recLen).toString('utf8')
        const eqIdx = recBytes.indexOf('=')
        if (eqIdx !== -1) {
          const k = recBytes.slice(recBytes.indexOf(' ') + 1, eqIdx)
          const v = recBytes.slice(eqIdx + 1).replace(/\n$/, '')
          if (k === 'path') {
            nextPaxPath = v
          }
        }
        cursor += recBytes.length
      }
    } else if (typeFlag === 0x30 /* '0' */ || typeFlag === 0x00) {
      let filePath = nextPaxPath
      nextPaxPath = null
      if (!filePath) {
        const namePart = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
        const prefixPart = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
        filePath = prefixPart ? `${prefixPart}/${namePart}` : namePart
      }
      const content = tarBuf.subarray(dataStart, dataEnd).toString('utf8')
      files.push({ path: filePath, content })
    } else {
      nextPaxPath = null
    }

    offset = dataStart + paddedSize
  }

  return files
}

interface HeadBaselineIndex {
  headSha: string
  byId: Map<string, KbParsedCardFile>
  sortedCards: KbParsedCardFile[]
  twinsByMainId: Map<string, KbParsedCardFile[]>
  citedByMap: Map<string, string[]>
  placementsByTarget: Map<string, KbPlacementInfo[]>
  structureParents: Map<string, string[]>
  forest: {
    roots: KbForestNode[]
    nursery: KbForestNode | null
  }
  summaries: KbCardSummary[]
  bm25: CardBm25Index
}

interface StoredDraftEntry {
  draftId: string
  createdAt: string
  updatedAt: string
  payload: KbDraftPayload
}

export class KbRepository {
  private readonly stateDir: string
  private readonly cacheByRoot = new Map<string, HeadBaselineIndex>()

  constructor(opts?: { stateDir?: string }) {
    this.stateDir = opts?.stateDir ?? DEFAULT_STATE_DIR
  }

  private draftStorePath(rootDir: string): string {
    const real = existsSync(rootDir) ? realpathSync(rootDir) : path.resolve(rootDir)
    const key = createHash('sha256').update(real).digest('hex').slice(0, 16)
    return path.join(this.stateDir, 'drafts', `${key}.json`)
  }

  private readStoredDrafts(rootDir: string): StoredDraftEntry[] {
    const file = this.draftStorePath(rootDir)
    if (!existsSync(file)) return []
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown
      return Array.isArray(raw) ? (raw as StoredDraftEntry[]) : []
    } catch {
      return []
    }
  }

  private writeStoredDrafts(rootDir: string, entries: StoredDraftEntry[]): void {
    const file = this.draftStorePath(rootDir)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify(entries, null, 2)}\n`, 'utf8')
    renameSync(tmp, file)
  }

  private async ensureGitIdentity(rootDir: string): Promise<void> {
    const nameRes = await runGit(rootDir, ['config', '--get', 'user.name'], {
      allowExitCodes: [1],
    })
    if (!nameRes.stdout.trim()) {
      await runGit(rootDir, ['config', 'user.name', 'kb-web'])
    }
    const emailRes = await runGit(rootDir, ['config', '--get', 'user.email'], {
      allowExitCodes: [1],
    })
    if (!emailRes.stdout.trim()) {
      await runGit(rootDir, ['config', 'user.email', 'kb-web@ursi.local'])
    }
  }

  /**
   * 同步根目录 `AGENTS.md`：内容与当前代码版本不一致时覆盖，返回是否发生了写入。
   * 调用方据此决定是否把它纳入下一次提交，让契约跟代码一起版本化。
   */
  private syncAgentsMd(rootDir: string): boolean {
    const agentsPath = path.join(rootDir, 'AGENTS.md')
    const next = buildKbAgentsMd(CLI_INVOCATION)
    if (existsSync(agentsPath) && readFileSync(agentsPath, 'utf8') === next) {
      return false
    }
    writeFileSync(agentsPath, next, 'utf8')
    return true
  }

  /**
   * 初始化知识库根目录：
   * - 确保为合法本机 Git 仓库
   * - 同步根目录 `AGENTS.md`
   * - 若传 `bootstrapBaseline: true` 且尚无提交，则自动初始化 `S0-未分化前沿苗圃.md` 并生成首个基线提交
   */
  async ensureRepo(rootDir: string, opts?: { bootstrapBaseline?: boolean }): Promise<void> {
    mkdirSync(rootDir, { recursive: true })
    if (!existsSync(path.join(rootDir, '.git'))) {
      await runGit(rootDir, ['init', '-b', 'main']).catch(async () => {
        await runGit(rootDir, ['init'])
      })
    }
    await this.ensureGitIdentity(rootDir)
    this.syncAgentsMd(rootDir)

    if (opts?.bootstrapBaseline) {
      const headSha = await this.getHeadSha(rootDir)
      if (!headSha) {
        const nurseryPath = path.join(rootDir, NURSERY_FILENAME)
        if (!existsSync(nurseryPath)) {
          writeFileSync(nurseryPath, buildInitialNurseryCard(), 'utf8')
        }
        await runGit(rootDir, ['add', '--', 'AGENTS.md', NURSERY_FILENAME])
        await runGit(rootDir, ['commit', '-m', 'chore(kb): 初始化卡片盒基线与 S0 前沿苗圃'])
      }
    }
  }

  async getHeadSha(rootDir: string): Promise<string | null> {
    if (!existsSync(path.join(rootDir, '.git'))) return null
    const res = await runGit(rootDir, ['rev-parse', '--verify', 'HEAD'], {
      allowExitCodes: [1, 128],
    })
    if (res.code !== 0) return null
    const sha = res.stdout.trim()
    return sha || null
  }

  private async loadHeadIndex(rootDir: string): Promise<HeadBaselineIndex | null> {
    const realRoot = existsSync(rootDir) ? realpathSync(rootDir) : path.resolve(rootDir)
    const headSha = await this.getHeadSha(realRoot)
    if (!headSha) {
      this.cacheByRoot.delete(realRoot)
      return null
    }

    const cached = this.cacheByRoot.get(realRoot)
    if (cached && cached.headSha === headSha) {
      return cached
    }

    const { stdout: tarBuffer } = await execFileAsync(
      'git',
      ['-C', realRoot, 'archive', '--format=tar', headSha],
      { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 },
    )

    const rawFiles = extractTarFiles(tarBuffer)
    const parsedCards: KbParsedCardFile[] = []
    for (const f of rawFiles) {
      if (f.path.includes('/')) continue
      if (isIgnoredRootFile(f.path)) continue
      if (!f.path.endsWith('.md')) continue
      parsedCards.push(parseCardMarkdown(f.path, f.content))
    }

    const index = this.buildBaselineIndex(headSha, parsedCards)
    this.cacheByRoot.set(realRoot, index)
    return index
  }

  private buildBaselineIndex(headSha: string, parsedCards: KbParsedCardFile[]): HeadBaselineIndex {
    const sortedCards = [...parsedCards].sort((a, b) => compareCardIds(a.id, b.id))
    const byId = new Map<string, KbParsedCardFile>()
    for (const c of sortedCards) {
      if (c.id) byId.set(c.id, c)
    }

    const twinsByMainId = new Map<string, KbParsedCardFile[]>()
    for (const c of sortedCards) {
      if (c.kind === 'knowledge' && c.twinSuffix !== null && c.mainId) {
        let list = twinsByMainId.get(c.mainId)
        if (!list) {
          list = []
          twinsByMainId.set(c.mainId, list)
        }
        list.push(c)
      }
    }

    // 构建反向引文 citedBy
    const citedByMap = new Map<string, string[]>()
    for (const c of sortedCards) {
      for (const refId of c.refs) {
        if (!byId.has(refId)) continue
        let list = citedByMap.get(refId)
        if (!list) {
          list = []
          citedByMap.set(refId, list)
        }
        list.push(c.id)
      }
    }

    // 构建结构父子关系与挂载信息
    const structureParents = new Map<string, string[]>()
    for (const c of sortedCards) {
      if (c.kind !== 'structure') continue
      for (const port of c.ports) {
        for (const entry of port.entries) {
          const target = byId.get(entry.targetId)
          if (target?.kind === 'structure') {
            let parents = structureParents.get(target.id)
            if (!parents) {
              parents = []
              structureParents.set(target.id, parents)
            }
            parents.push(c.id)
          }
        }
      }
    }

    const computeAncestorChain = (structId: string): Array<{ id: string; title: string }> => {
      const chain: Array<{ id: string; title: string }> = []
      const visited = new Set<string>()
      let cur: string | undefined = structId
      while (cur && !visited.has(cur)) {
        visited.add(cur)
        const sc = byId.get(cur)
        if (!sc) break
        chain.unshift({ id: sc.id, title: sc.title })
        const parents = structureParents.get(cur)
        cur = parents?.[0]
      }
      return chain
    }

    const placementsByTarget = new Map<string, KbPlacementInfo[]>()
    for (const c of sortedCards) {
      if (c.kind !== 'structure') continue
      const ancestorPath = computeAncestorChain(c.id)
      for (const port of c.ports) {
        const resolvedEntries = port.entries
          .map((e) => {
            const t = byId.get(e.targetId)
            return t ? { id: t.id, kind: t.kind, title: t.title, reason: e.reason } : null
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)

        for (const entry of port.entries) {
          const target = byId.get(entry.targetId)
          if (!target) continue
          const siblings = resolvedEntries.filter((s) => s.id !== target.id)
          const placement: KbPlacementInfo = {
            structureId: c.id,
            structureTitle: c.title,
            portName: port.name,
            reason: entry.reason,
            path: ancestorPath,
            siblings,
          }
          let list = placementsByTarget.get(target.id)
          if (!list) {
            list = []
            placementsByTarget.set(target.id, list)
          }
          list.push(placement)

          // 孪生续卡共享主卡的结构归属链
          if (target.kind === 'knowledge' && target.twinSuffix === null) {
            for (const twin of twinsByMainId.get(target.id) ?? []) {
              let twinList = placementsByTarget.get(twin.id)
              if (!twinList) {
                twinList = []
                placementsByTarget.set(twin.id, twinList)
              }
              twinList.push(placement)
            }
          }
        }
      }
    }

    // 构建结构森林树
    const buildForestNode = (structCard: KbParsedCardFile, trail: Set<string>): KbForestNode => {
      const nextTrail = new Set(trail)
      nextTrail.add(structCard.id)
      let totalUnitCount = 0

      const ports = structCard.ports.map((port) => {
        const entries = port.entries
          .map((e) => {
            const target = byId.get(e.targetId)
            if (!target) return null
            const twinIds =
              target.kind === 'knowledge'
                ? (twinsByMainId.get(target.id) ?? []).map((t) => t.id)
                : []
            const childNode =
              target.kind === 'structure' && !nextTrail.has(target.id)
                ? buildForestNode(target, nextTrail)
                : undefined
            return {
              id: target.id,
              kind: target.kind,
              title: target.title,
              twinIds,
              reason: e.reason,
              ...(childNode ? { childNode } : {}),
            }
          })
          .filter((x): x is NonNullable<typeof x> => x !== null)

        // 孪生续卡已归并在主卡槽位内，此处 entries.length 即为严格的独立逻辑单元数
        totalUnitCount += entries.length
        return {
          name: port.name,
          unitCount: entries.length,
          entries,
        }
      })

      return {
        id: structCard.id,
        title: structCard.title,
        isNursery: structCard.isNursery,
        wordCount: structCard.wordStats.total,
        totalUnitCount,
        ports,
      }
    }

    const roots: KbForestNode[] = []
    let nursery: KbForestNode | null = null
    for (const c of sortedCards) {
      if (c.kind !== 'structure') continue
      if (c.isNursery) {
        nursery = buildForestNode(c, new Set())
      } else if ((structureParents.get(c.id)?.length ?? 0) === 0) {
        roots.push(buildForestNode(c, new Set()))
      }
    }

    const summaries: KbCardSummary[] = sortedCards.map((c) => {
      const twinIds =
        c.kind === 'knowledge' && c.twinSuffix === null
          ? (twinsByMainId.get(c.id) ?? []).map((t) => t.id)
          : []
      const citedBy = citedByMap.get(c.id) ?? []
      const unitCount =
        c.kind === 'structure'
          ? c.ports.reduce((acc, p) => acc + p.entries.length, 0)
          : (placementsByTarget.get(c.id)?.length ?? 0)
      return {
        id: c.id,
        kind: c.kind,
        isNursery: c.isNursery,
        mainId: c.mainId,
        twinSuffix: c.twinSuffix,
        twinIds,
        title: c.title,
        filename: c.filename,
        cues: c.cues,
        refs: c.refs,
        citedBy,
        created: c.created,
        wordCount: c.wordStats.total,
        svgCount: c.wordStats.svgCount,
        portCount: c.ports.length,
        unitCount,
      }
    })

    const bm25Docs = sortedCards.map((c) => {
      const placements = placementsByTarget.get(c.id) ?? []
      const portReasons =
        c.kind === 'structure'
          ? c.ports.flatMap((p) => [p.name, ...p.entries.map((e) => e.reason)])
          : placements.map((p) => `${p.portName} ${p.reason}`)
      return {
        id: c.id,
        title: c.title,
        cues: c.cues,
        portReasons,
        content: c.content,
        citedByCount: (citedByMap.get(c.id) ?? []).length,
      }
    })

    const bm25 = new CardBm25Index(bm25Docs)

    return {
      headSha,
      byId,
      sortedCards,
      twinsByMainId,
      citedByMap,
      placementsByTarget,
      structureParents,
      forest: { roots, nursery },
      summaries,
      bm25,
    }
  }

  /**
   * 在内存基线副本上模拟应用一条待入盒草稿，产出：
   * - 变更或新增的文件集合
   * - 待删除的旧重命名文件名集合
   * - 全库五项门禁校验结果
   */
  private simulateDraftOnSnapshot(
    baselineCards: Map<string, KbParsedCardFile>,
    payload: KbDraftPayload,
  ): {
    summaryTitle: string
    primaryId: string
    changedFiles: Array<{ id: string; filename: string; raw: string; oldFilename?: string }>
    lintIssues: KbLintIssue[]
  } {
    const working = new Map<string, KbParsedCardFile>(baselineCards)
    const changedFiles: Array<{ id: string; filename: string; raw: string; oldFilename?: string }> = []

    // 确保冷启动基线具备 S0 苗圃卡
    if (!working.has(NURSERY_ID)) {
      const nurseryRaw = buildInitialNurseryCard()
      const parsedNursery = parseCardMarkdown(NURSERY_FILENAME, nurseryRaw)
      working.set(NURSERY_ID, parsedNursery)
      changedFiles.push({
        id: NURSERY_ID,
        filename: NURSERY_FILENAME,
        raw: nurseryRaw,
      })
    }

    const nextKnowledgeRootId = (): string => {
      let maxNum = 0
      for (const c of working.values()) {
        if (c.kind === 'knowledge' && c.rootNumber !== null && c.rootNumber > maxNum) {
          maxNum = c.rootNumber
        }
      }
      return String(maxNum + 1)
    }

    const nextStructureId = (): string => {
      let maxNum = 0
      for (const c of working.values()) {
        if (c.kind === 'structure' && c.rootNumber !== null && c.rootNumber > maxNum) {
          maxNum = c.rootNumber
        }
      }
      return `S${maxNum + 1}`
    }

    const putCard = (id: string, title: string, raw: string, oldFilename?: string) => {
      const safeTitle = title.trim() || '未命名'
      const filename = buildCardFilename(id, safeTitle)
      const parsed = parseCardMarkdown(filename, raw)
      working.set(id, parsed)
      const existingIdx = changedFiles.findIndex((f) => f.id === id)
      const record = { id, filename, raw, ...(oldFilename ? { oldFilename } : {}) }
      if (existingIdx >= 0) {
        const prevOld = changedFiles[existingIdx]!.oldFilename
        changedFiles[existingIdx] = {
          ...record,
          ...(prevOld ? { oldFilename: prevOld } : {}),
        }
      } else {
        changedFiles.push(record)
      }
    }

    const applyPlacementsToStructures = (
      mainCardId: string,
      placements: Array<{ structureId: string; portName: string; reason: string }>,
      removeExistingFirst: boolean,
    ): KbLintIssue[] => {
      const preIssues: KbLintIssue[] = []

      if (removeExistingFirst) {
        for (const sc of working.values()) {
          if (sc.kind !== 'structure') continue
          const hadTarget = sc.ports.some((p) => p.entries.some((e) => e.targetId === mainCardId))
          if (!hadTarget) continue
          const nextPorts: KbDraftStructurePortInput[] = sc.ports.map((p) => ({
            name: p.name,
            entries: p.entries
              .filter((e) => e.targetId !== mainCardId)
              .map((e) => ({ targetId: e.targetId, reason: e.reason })),
          }))
          const raw = serializeStructureCard({
            id: sc.id,
            title: sc.title,
            cues: sc.cues,
            created: sc.created,
            content: sc.content,
            ports: nextPorts,
          })
          putCard(sc.id, sc.title, raw)
        }
      }

      for (const pl of placements) {
        const structId = pl.structureId.trim()
        const sc = working.get(structId)
        if (!sc || sc.kind !== 'structure') {
          preIssues.push({
            code: 'target_structure_not_found',
            message: `目标结构卡「${structId}」不存在`,
            cardId: mainCardId,
          })
          continue
        }

        const nextPorts: KbDraftStructurePortInput[] = sc.ports.map((p) => ({
          name: p.name,
          entries: p.entries.map((e) => ({ targetId: e.targetId, reason: e.reason })),
        }))

        const wantedPort = pl.portName.trim()
        let matchedPort = nextPorts.find((p) => p.name === wantedPort)
        if (!matchedPort && sc.isNursery) {
          if (nextPorts.length === 0) {
            matchedPort = { name: wantedPort || '待归拢前沿卡片', entries: [] }
            nextPorts.push(matchedPort)
          } else {
            matchedPort = nextPorts[0]!
          }
        }

        if (!matchedPort) {
          preIssues.push({
            code: 'target_port_not_found',
            message: `结构卡「${structId}」不存在分叉端口「${wantedPort}」`,
            cardId: structId,
          })
          continue
        }

        const existingEntry = matchedPort.entries.find((e) => e.targetId === mainCardId)
        if (existingEntry) {
          existingEntry.reason = pl.reason.trim()
        } else {
          matchedPort.entries.push({
            targetId: mainCardId,
            reason: pl.reason.trim(),
          })
        }

        const raw = serializeStructureCard({
          id: sc.id,
          title: sc.title,
          cues: sc.cues,
          created: sc.created,
          content: sc.content,
          ports: nextPorts,
        })
        putCard(sc.id, sc.title, raw)
      }

      return preIssues
    }

    const extraIssues: KbLintIssue[] = []
    let summaryTitle = ''
    let primaryId = ''

    if (payload.action === 'create_knowledge') {
      const assignedId = nextKnowledgeRootId()
      primaryId = assignedId
      const title = (payload.title ?? '').trim()
      summaryTitle = `新知识卡 [待赋号 #${assignedId}] ${title || '未命名'}`
      const raw = serializeKnowledgeCard({
        id: assignedId,
        title,
        cues: payload.cues,
        refs: payload.refs,
        content: payload.content ?? '',
      })
      putCard(assignedId, title, raw)
      extraIssues.push(
        ...applyPlacementsToStructures(assignedId, payload.placements ?? [], false),
      )
    } else if (payload.action === 'create_twin') {
      const mainId = (payload.mainId ?? '').trim()
      const mainCard = working.get(mainId)
      let assignedId = `${mainId || '1'}a`
      if (!mainCard || mainCard.kind !== 'knowledge' || mainCard.twinSuffix !== null) {
        extraIssues.push({
          code: 'invalid_main_card',
          message: `指定的孪生主卡「${mainId}」不存在或不是主知识卡`,
          cardId: mainId,
        })
      } else {
        const usedLetters = new Set<string>()
        for (const c of working.values()) {
          if (c.kind === 'knowledge' && c.mainId === mainId && c.twinSuffix) {
            usedLetters.add(c.twinSuffix)
          }
        }
        let chosen: string | null = null
        for (let code = 97; code <= 122; code += 1) {
          const ch = String.fromCharCode(code)
          if (!usedLetters.has(ch)) {
            chosen = ch
            break
          }
        }
        if (!chosen) {
          extraIssues.push({
            code: 'twin_limit_exceeded',
            message: `主知识卡「${mainId}」的同源续卡已达 26 张上限`,
            cardId: mainId,
          })
        } else {
          assignedId = `${mainId}${chosen}`
        }
      }
      primaryId = assignedId
      const title = (payload.title ?? '').trim()
      summaryTitle = `孪生续卡 [待赋号 #${assignedId}] ${title || '未命名'}`
      const raw = serializeKnowledgeCard({
        id: assignedId,
        title,
        cues: payload.cues,
        refs: payload.refs,
        content: payload.content ?? '',
      })
      putCard(assignedId, title, raw)
    } else if (payload.action === 'update_card') {
      const targetId = (payload.targetId ?? '').trim()
      primaryId = targetId
      const existing = working.get(targetId)
      if (!existing) {
        extraIssues.push({
          code: 'card_not_found',
          message: `待修订卡片「${targetId}」不存在`,
          cardId: targetId,
        })
        summaryTitle = `修订不存在卡片 ${targetId}`
      } else {
        const title = (payload.title ?? existing.title).trim()
        summaryTitle = `修订卡片 [${targetId}] ${title}`
        const oldFilename =
          buildCardFilename(targetId, title) !== existing.filename
            ? existing.filename
            : undefined

        if (existing.kind === 'knowledge') {
          const raw = serializeKnowledgeCard({
            id: targetId,
            title,
            cues: payload.cues ?? existing.cues,
            refs: payload.refs ?? existing.refs,
            created: existing.created,
            content: payload.content ?? existing.content,
          })
          putCard(targetId, title, raw, oldFilename)
          if (payload.placements && existing.twinSuffix === null) {
            extraIssues.push(
              ...applyPlacementsToStructures(targetId, payload.placements, true),
            )
          }
        } else {
          const ports: KbDraftStructurePortInput[] =
            payload.ports ??
            existing.ports.map((p) => ({
              name: p.name,
              entries: p.entries.map((e) => ({ targetId: e.targetId, reason: e.reason })),
            }))
          const raw = serializeStructureCard({
            id: targetId,
            title: existing.isNursery ? NURSERY_TITLE : title,
            cues: payload.cues ?? existing.cues,
            created: existing.created,
            content: payload.content ?? existing.content,
            ports,
          })
          putCard(
            targetId,
            existing.isNursery ? NURSERY_TITLE : title,
            raw,
            existing.isNursery ? undefined : oldFilename,
          )
        }
      }
    } else if (payload.action === 'evolve_structure') {
      const patches = payload.structures ?? []
      if (patches.length === 0) {
        extraIssues.push({
          code: 'empty_structure_evolution',
          message: '结构演化提案至少需包含 1 张新建或调整的结构卡',
        })
      }
      const tempIdMap = new Map<string, string>()
      const resolvedPatches: Array<{
        finalId: string
        isNew: boolean
        patch: (typeof patches)[number]
      }> = []

      for (const patch of patches) {
        const rawId = (patch.id ?? '').trim()
        const isNew = !rawId || rawId.toUpperCase() === 'NEW' || rawId.startsWith('$')
        let finalId = rawId
        if (isNew) {
          finalId = nextStructureId()
          // 预占位防止同一提案多张新结构卡撞号
          working.set(
            finalId,
            parseCardMarkdown(
              buildCardFilename(finalId, patch.title || '新结构'),
              serializeStructureCard({
                id: finalId,
                title: patch.title || '新结构',
                content: patch.content,
                ports: [],
              }),
            ),
          )
          if (patch.tempRef) tempIdMap.set(patch.tempRef.trim(), finalId)
          if (rawId.startsWith('$')) tempIdMap.set(rawId, finalId)
        } else if (!working.has(finalId)) {
          extraIssues.push({
            code: 'structure_not_found',
            message: `待调整的结构卡「${finalId}」不存在`,
            cardId: finalId,
          })
          continue
        }
        resolvedPatches.push({ finalId, isNew, patch })
      }

      for (const { finalId, isNew, patch } of resolvedPatches) {
        if (!primaryId) primaryId = finalId
        const prev = isNew ? undefined : baselineCards.get(finalId)
        const finalTitle = finalId === NURSERY_ID ? NURSERY_TITLE : patch.title.trim()
        const oldFilename =
          prev && buildCardFilename(finalId, finalTitle) !== prev.filename
            ? prev.filename
            : undefined

        const mappedPorts: KbDraftStructurePortInput[] = patch.ports.map((p) => ({
          name: p.name,
          entries: p.entries.map((e) => ({
            targetId: tempIdMap.get(e.targetId.trim()) ?? e.targetId.trim(),
            reason: e.reason,
          })),
        }))

        const raw = serializeStructureCard({
          id: finalId,
          title: finalTitle,
          cues: patch.cues ?? prev?.cues,
          created: prev?.created,
          content: patch.content,
          ports: mappedPorts,
        })
        putCard(finalId, finalTitle, raw, oldFilename)
      }

      const labelList = resolvedPatches.map((r) => `${r.finalId}(${r.patch.title.trim()})`).join('、')
      summaryTitle = payload.note?.trim()
        ? `结构演化：${payload.note.trim()}`
        : `结构演化 [${labelList || '未命名'}]`
    }

    const snapshotIssues = lintCardSnapshot([...working.values()])
    return {
      summaryTitle,
      primaryId,
      changedFiles,
      lintIssues: [...extraIssues, ...snapshotIssues],
    }
  }

  private async hydrateDraftRecords(rootDir: string): Promise<KbDraftRecord[]> {
    const index = await this.loadHeadIndex(rootDir)
    const baselineMap = index ? index.byId : new Map<string, KbParsedCardFile>()
    const stored = this.readStoredDrafts(rootDir)
    return stored.map((entry) => {
      const sim = this.simulateDraftOnSnapshot(baselineMap, entry.payload)
      return {
        draftId: entry.draftId,
        createdAt: entry.createdAt,
        updatedAt: entry.updatedAt,
        payload: entry.payload,
        summaryTitle: sim.summaryTitle,
        lintIssues: sim.lintIssues,
        previewFiles: sim.changedFiles.map(({ id, filename, raw }) => ({ id, filename, raw })),
      }
    })
  }

  async getOverview(rootDir: string, kbHome: string): Promise<KbOverviewResponse> {
    const index = await this.loadHeadIndex(rootDir)
    const drafts = await this.hydrateDraftRecords(rootDir)

    if (!index) {
      return {
        kbHome,
        rootDir,
        headSha: null,
        cards: [],
        forest: { roots: [], nursery: null },
        drafts,
        stats: {
          knowledgeMainCount: 0,
          knowledgeTwinCount: 0,
          structureCount: 0,
          draftCount: drafts.length,
        },
      }
    }

    let knowledgeMainCount = 0
    let knowledgeTwinCount = 0
    let structureCount = 0
    for (const c of index.sortedCards) {
      if (c.kind === 'structure') {
        if (!c.isNursery) structureCount += 1
      } else if (c.twinSuffix === null) {
        knowledgeMainCount += 1
      } else {
        knowledgeTwinCount += 1
      }
    }

    return {
      kbHome,
      rootDir,
      headSha: index.headSha,
      cards: index.summaries,
      forest: index.forest,
      drafts,
      stats: {
        knowledgeMainCount,
        knowledgeTwinCount,
        structureCount,
        draftCount: drafts.length,
      },
    }
  }

  async getForest(rootDir: string): Promise<{
    headSha: string | null
    roots: KbForestNode[]
    nursery: KbForestNode | null
  }> {
    const index = await this.loadHeadIndex(rootDir)
    if (!index) {
      return { headSha: null, roots: [], nursery: null }
    }
    return {
      headSha: index.headSha,
      roots: index.forest.roots,
      nursery: index.forest.nursery,
    }
  }

  async listCards(
    rootDir: string,
    opts?: { kind?: 'knowledge' | 'structure'; q?: string; sort?: 'id' | 'cited' },
  ): Promise<{ headSha: string | null; total: number; cards: KbCardSummary[] }> {
    const index = await this.loadHeadIndex(rootDir)
    if (!index) return { headSha: null, total: 0, cards: [] }

    let list = index.summaries
    if (opts?.kind) {
      list = list.filter((c) => c.kind === opts.kind)
    }
    if (opts?.q && opts.q.trim()) {
      const hits = index.bm25.search(opts.q, 50)
      const rank = new Map(hits.map((h, i) => [h.id, i]))
      list = list
        .filter((c) => rank.has(c.id))
        .sort((a, b) => (rank.get(a.id) ?? 999) - (rank.get(b.id) ?? 999))
    } else if (opts?.sort === 'cited') {
      list = [...list].sort(
        (a, b) => b.citedBy.length - a.citedBy.length || compareCardIds(a.id, b.id),
      )
    }

    return {
      headSha: index.headSha,
      total: list.length,
      cards: list,
    }
  }

  async getCardDetail(rootDir: string, cardId: string): Promise<{
    headSha: string
    card: KbCardDetail
  }> {
    const index = await this.loadHeadIndex(rootDir)
    if (!index) {
      throw new KbRepoError(404, 'not_found', '知识库尚无已确认基线')
    }
    const target = index.byId.get(cardId.trim())
    if (!target) {
      throw new KbRepoError(404, 'not_found', `未找到卡片编号「${cardId}」`)
    }

    const toRefSummary = (id: string): KbCardRefSummary | null => {
      const c = index.byId.get(id)
      if (!c) return null
      return { id: c.id, kind: c.kind, title: c.title, filename: c.filename }
    }

    const mainId = target.kind === 'knowledge' ? target.mainId : null
    const twinGroupCards: KbParsedCardFile[] = []
    if (target.kind === 'knowledge' && mainId) {
      const mainCard = index.byId.get(mainId)
      if (mainCard) twinGroupCards.push(mainCard)
      for (const tw of index.twinsByMainId.get(mainId) ?? []) {
        twinGroupCards.push(tw)
      }
    }

    const resolvedPorts: KbResolvedBranchPort[] =
      target.kind === 'structure'
        ? target.ports.map((p) => {
            const entries = p.entries
              .map((e) => {
                const tc = index.byId.get(e.targetId)
                if (!tc) return null
                const twinIds =
                  tc.kind === 'knowledge'
                    ? (index.twinsByMainId.get(tc.id) ?? []).map((t) => t.id)
                    : []
                return {
                  targetId: tc.id,
                  targetKind: tc.kind,
                  title: tc.title,
                  filename: tc.filename,
                  twinIds,
                  reason: e.reason,
                }
              })
              .filter((x): x is NonNullable<typeof x> => x !== null)
            return {
              name: p.name,
              unitCount: entries.length,
              entries,
            }
          })
        : []

    const refs = target.refs
      .map(toRefSummary)
      .filter((x): x is KbCardRefSummary => x !== null)
    const citedBy = (index.citedByMap.get(target.id) ?? [])
      .map(toRefSummary)
      .filter((x): x is KbCardRefSummary => x !== null)

    return {
      headSha: index.headSha,
      card: {
        id: target.id,
        kind: target.kind,
        isNursery: target.isNursery,
        mainId,
        twinSuffix: target.twinSuffix,
        twins: twinGroupCards.map((c) => ({
          id: c.id,
          title: c.title,
          filename: c.filename,
          content: c.content,
          cues: c.cues,
          refs: c.refs,
          wordCount: c.wordStats.total,
          svgCount: c.wordStats.svgCount,
        })),
        title: target.title,
        filename: target.filename,
        cues: target.cues,
        created: target.created,
        content: target.content,
        raw: target.raw,
        wordCount: target.wordStats.total,
        svgCount: target.wordStats.svgCount,
        refs,
        citedBy,
        placements: index.placementsByTarget.get(target.id) ?? [],
        ports: resolvedPorts,
      },
    }
  }

  /**
   * 面向 Router 与无状态 Agent 的只读 BM25 检索契约（严格只读 Git HEAD）：
   * 返回完整原子卡片及同组孪生续卡、宿主结构归属路径（含单行原因）与正反向引文脉络。
   */
  async search(
    rootDir: string,
    query: string,
    limit = 6,
  ): Promise<{
    headSha: string | null
    query: string
    total: number
    snippets: KbSearchSnippet[]
  }> {
    const index = await this.loadHeadIndex(rootDir)
    if (!index) {
      return { headSha: null, query, total: 0, snippets: [] }
    }

    const cappedLimit = Math.max(1, Math.min(20, Math.floor(limit)))
    const rawHits = index.bm25.search(query, cappedLimit * 2)

    const seenGroups = new Set<string>()
    const snippets: KbSearchSnippet[] = []

    const toRefSummary = (id: string): KbCardRefSummary | null => {
      const c = index.byId.get(id)
      if (!c) return null
      return { id: c.id, kind: c.kind, title: c.title, filename: c.filename }
    }

    for (const hit of rawHits) {
      const card = index.byId.get(hit.id)
      if (!card || card.isNursery) continue

      const groupKey = card.kind === 'knowledge' && card.mainId ? `k:${card.mainId}` : `s:${card.id}`
      if (seenGroups.has(groupKey)) continue
      seenGroups.add(groupKey)

      const twins: Array<{ id: string; title: string; content: string }> = []
      if (card.kind === 'knowledge' && card.mainId) {
        const mainCard = index.byId.get(card.mainId)
        if (mainCard && mainCard.id !== card.id) {
          twins.push({ id: mainCard.id, title: mainCard.title, content: mainCard.content })
        }
        for (const tw of index.twinsByMainId.get(card.mainId) ?? []) {
          if (tw.id !== card.id) {
            twins.push({ id: tw.id, title: tw.title, content: tw.content })
          }
        }
      }

      const placements = (index.placementsByTarget.get(card.id) ?? []).map((p) => ({
        structureId: p.structureId,
        structureTitle: p.structureTitle,
        portName: p.portName,
        reason: p.reason,
        ancestors: p.path,
        siblings: p.siblings.map((s) => ({ id: s.id, title: s.title, reason: s.reason })),
      }))

      const refs = card.refs.map(toRefSummary).filter((x): x is KbCardRefSummary => x !== null)
      const citedBy = (index.citedByMap.get(card.id) ?? [])
        .map(toRefSummary)
        .filter((x): x is KbCardRefSummary => x !== null)

      const contextLines: string[] = [`[${card.id}] ${card.title}`, card.content]
      if (twins.length > 0) {
        for (const tw of twins) {
          contextLines.push(`\n--- 同源续卡 [${tw.id}] ${tw.title} ---\n${tw.content}`)
        }
      }
      if (placements.length > 0) {
        const plSummary = placements
          .map(
            (p) =>
              `${p.ancestors.map((a) => `${a.id}:${a.title}`).join(' › ')} # ${p.portName}（原因：${p.reason}）`,
          )
          .join('；')
        contextLines.push(`\n[结构定位] ${plSummary}`)
      }
      if (refs.length > 0) {
        contextLines.push(`[前序参考 refs] ${refs.map((r) => `${r.id}:${r.title}`).join(', ')}`)
      }
      if (citedBy.length > 0) {
        contextLines.push(`[后继衍生 citedBy] ${citedBy.map((r) => `${r.id}:${r.title}`).join(', ')}`)
      }

      snippets.push({
        ref: card.id,
        id: card.id,
        path: card.filename,
        filename: card.filename,
        kind: card.kind,
        title: card.title,
        cues: card.cues,
        content: contextLines.join('\n'),
        enrichedContent: contextLines.join('\n'),
        wordCount: card.wordStats.total,
        svgCount: card.wordStats.svgCount,
        score: hit.score,
        twins,
        placements,
        refs,
        citedBy,
      })

      if (snippets.length >= cappedLimit) break
    }

    return {
      headSha: index.headSha,
      query,
      total: snippets.length,
      snippets,
    }
  }

  async createDraft(rootDir: string, payload: KbDraftPayload): Promise<KbDraftRecord> {
    const now = new Date().toISOString()
    const draftId = `draft_${randomUUID().slice(0, 8)}`
    const entries = this.readStoredDrafts(rootDir)
    entries.unshift({
      draftId,
      createdAt: now,
      updatedAt: now,
      payload,
    })
    this.writeStoredDrafts(rootDir, entries)
    const hydrated = await this.hydrateDraftRecords(rootDir)
    return hydrated.find((d) => d.draftId === draftId)!
  }

  async getDraft(rootDir: string, draftId: string): Promise<KbDraftRecord> {
    const hydrated = await this.hydrateDraftRecords(rootDir)
    const hit = hydrated.find((d) => d.draftId === draftId)
    if (!hit) {
      throw new KbRepoError(404, 'not_found', `未找到待入盒草稿「${draftId}」`)
    }
    return hit
  }

  async updateDraft(rootDir: string, draftId: string, payload: KbDraftPayload): Promise<KbDraftRecord> {
    const entries = this.readStoredDrafts(rootDir)
    const idx = entries.findIndex((d) => d.draftId === draftId)
    if (idx === -1) {
      throw new KbRepoError(404, 'not_found', `未找到待入盒草稿「${draftId}」`)
    }
    entries[idx] = {
      ...entries[idx]!,
      updatedAt: new Date().toISOString(),
      payload,
    }
    this.writeStoredDrafts(rootDir, entries)
    const hydrated = await this.hydrateDraftRecords(rootDir)
    return hydrated.find((d) => d.draftId === draftId)!
  }

  async discardDraft(rootDir: string, draftId: string): Promise<{ ok: true; draftId: string }> {
    const entries = this.readStoredDrafts(rootDir)
    const next = entries.filter((d) => d.draftId !== draftId)
    if (next.length === entries.length) {
      throw new KbRepoError(404, 'not_found', `未找到待入盒草稿「${draftId}」`)
    }
    this.writeStoredDrafts(rootDir, next)
    return { ok: true, draftId }
  }

  /**
   * 单轨原子确认入盒：
   * 1. 重新基于最新 Git HEAD 执行模拟与全库五项门禁校验
   * 2. 任一门禁失败立即返回 422 lint_failed，不产生任何提交
   * 3. 校验通过则原子写入/重命名卡片文件并执行 git commit
   */
  async approveDraft(
    rootDir: string,
    draftId: string,
    commitMessage?: string,
  ): Promise<{
    ok: true
    headSha: string
    primaryId: string
    committedFiles: string[]
  }> {
    await this.ensureRepo(rootDir)
    const realRoot = realpathSync(rootDir)
    const entries = this.readStoredDrafts(realRoot)
    const found = entries.find((d) => d.draftId === draftId)
    if (!found) {
      throw new KbRepoError(404, 'not_found', `未找到待入盒草稿「${draftId}」`)
    }

    const index = await this.loadHeadIndex(realRoot)
    const baselineMap = index ? index.byId : new Map<string, KbParsedCardFile>()
    const sim = this.simulateDraftOnSnapshot(baselineMap, found.payload)

    if (sim.lintIssues.length > 0) {
      throw new KbRepoError(
        422,
        'lint_failed',
        `门禁校验未通过（共 ${sim.lintIssues.length} 项）：${sim.lintIssues[0]!.message}`,
        sim.lintIssues,
      )
    }

    const pathsToStage = new Set<string>()
    if (this.syncAgentsMd(realRoot) || !index) {
      pathsToStage.add('AGENTS.md')
    }

    for (const fileChange of sim.changedFiles) {
      if (fileChange.oldFilename && fileChange.oldFilename !== fileChange.filename) {
        const oldAbs = path.join(realRoot, fileChange.oldFilename)
        if (existsSync(oldAbs)) {
          unlinkSync(oldAbs)
        }
        pathsToStage.add(fileChange.oldFilename)
      }
      const nextAbs = path.join(realRoot, fileChange.filename)
      writeFileSync(nextAbs, fileChange.raw, 'utf8')
      pathsToStage.add(fileChange.filename)
    }

    const stageList = [...pathsToStage]
    await runGit(realRoot, ['add', '-A', '--', ...stageList])
    const msg = commitMessage?.trim() || `kb: ${sim.summaryTitle}`
    await runGit(realRoot, ['commit', '--only', '-m', msg, '--', ...stageList])

    // 清理已入盒草稿并刷新缓存
    const remaining = entries.filter((d) => d.draftId !== draftId)
    this.writeStoredDrafts(realRoot, remaining)
    this.cacheByRoot.delete(realRoot)
    const newHeadSha = (await this.getHeadSha(realRoot))!

    return {
      ok: true,
      headSha: newHeadSha,
      primaryId: sim.primaryId,
      committedFiles: sim.changedFiles.map((f) => f.filename),
    }
  }

  /**
   * 安全删除已入盒卡片：
   * 若仍有 `refs` 引用、结构卡挂载引用，或删除结构卡会导致下属主知识卡失联，则拒绝删除（422 lint_failed）。
   */
  async deleteCard(
    rootDir: string,
    cardId: string,
  ): Promise<{ ok: true; headSha: string; deletedId: string }> {
    const realRoot = realpathSync(rootDir)
    const index = await this.loadHeadIndex(realRoot)
    if (!index) {
      throw new KbRepoError(404, 'not_found', '知识库尚无已确认基线')
    }
    const target = index.byId.get(cardId.trim())
    if (!target) {
      throw new KbRepoError(404, 'not_found', `未找到卡片「${cardId}」`)
    }
    if (target.isNursery) {
      throw new KbRepoError(400, 'bad_request', `禁止删除系统苗圃结构卡「${NURSERY_ID}」`)
    }

    const blockingIssues: KbLintIssue[] = []

    const citedBy = index.citedByMap.get(target.id) ?? []
    if (citedBy.length > 0) {
      blockingIssues.push({
        code: 'referenced_by_refs',
        message: `卡片「${target.id}」仍被以下卡片的有效参考 refs 引用：${citedBy.join('、')}`,
        cardId: target.id,
      })
    }

    if (target.kind === 'knowledge' && target.twinSuffix === null) {
      const twins = index.twinsByMainId.get(target.id) ?? []
      if (twins.length > 0) {
        blockingIssues.push({
          code: 'has_twin_cards',
          message: `主知识卡「${target.id}」下仍存在同源孪生续卡：${twins.map((t) => t.id).join('、')}`,
          cardId: target.id,
        })
      }
    }

    // 模拟从快照移除（对于主知识卡，若未被其他卡片引用，可一并从宿主结构卡分叉端口清理后再校验结构卡端口规则）
    const simulated = new Map<string, KbParsedCardFile>(index.byId)
    simulated.delete(target.id)

    const touchedStructureFiles: Array<{ filename: string; raw: string }> = []
    if (target.kind === 'knowledge' && target.twinSuffix === null) {
      for (const sc of simulated.values()) {
        if (sc.kind !== 'structure') continue
        const mentions = sc.ports.some((p) => p.entries.some((e) => e.targetId === target.id))
        if (!mentions) continue
        const nextPorts: KbDraftStructurePortInput[] = sc.ports.map((p) => ({
          name: p.name,
          entries: p.entries
            .filter((e) => e.targetId !== target.id)
            .map((e) => ({ targetId: e.targetId, reason: e.reason })),
        }))
        const raw = serializeStructureCard({
          id: sc.id,
          title: sc.title,
          cues: sc.cues,
          created: sc.created,
          content: sc.content,
          ports: nextPorts,
        })
        const reparsed = parseCardMarkdown(sc.filename, raw)
        simulated.set(sc.id, reparsed)
        touchedStructureFiles.push({ filename: sc.filename, raw })
      }
    } else if (target.kind === 'structure') {
      const parentPlacements = index.placementsByTarget.get(target.id) ?? []
      if (parentPlacements.length > 0) {
        blockingIssues.push({
          code: 'mounted_by_parent_structure',
          message: `结构卡「${target.id}」仍挂载在父结构卡端口中：${parentPlacements.map((p) => `${p.structureId}#${p.portName}`).join('、')}`,
          cardId: target.id,
        })
      }
    }

    const postDeleteIssues = [...blockingIssues, ...lintCardSnapshot([...simulated.values()])]
    if (postDeleteIssues.length > 0) {
      throw new KbRepoError(
        422,
        'lint_failed',
        `无法删除卡片「${target.id}」：${postDeleteIssues[0]!.message}`,
        postDeleteIssues,
      )
    }

    const absTarget = path.join(realRoot, target.filename)
    if (existsSync(absTarget)) {
      unlinkSync(absTarget)
    }
    const stageFiles = [target.filename]
    for (const sf of touchedStructureFiles) {
      writeFileSync(path.join(realRoot, sf.filename), sf.raw, 'utf8')
      stageFiles.push(sf.filename)
    }

    await runGit(realRoot, ['add', '-A', '--', ...stageFiles])
    await runGit(realRoot, [
      'commit',
      '--only',
      '-m',
      `kb: 删除卡片 [${target.id}] ${target.title}`,
      '--',
      ...stageFiles,
    ])

    this.cacheByRoot.delete(realRoot)
    const newHeadSha = (await this.getHeadSha(realRoot))!
    return { ok: true, headSha: newHeadSha, deletedId: target.id }
  }
}
