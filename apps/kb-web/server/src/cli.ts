/**
 * kb：Agent 与人共用的卡片盒命令行入口。
 *
 * 只有三条命令，对应 Agent 对知识库的三种意图：读、顺藤摸瓜、写。
 * - kb search <查询词>  读：库里关于某件事有什么
 * - kb show <编号>      顺藤摸瓜：这张卡及其前后文是什么
 * - kb propose          写：这件事值得入库，提交草稿等人工确认
 *
 * 直接复用 KbRepository，与 HTTP 接口走同一段代码，不依赖服务在线。
 * 输出是给人读的纯文本，同时也是给 Agent 读的：没有 JSON，没有表格，没有颜色。
 */
import { readFileSync } from 'node:fs'
import { CLI_INVOCATION, createKbConfigStore, DEFAULT_STATE_DIR } from './config.ts'
import { KbRepoError, KbRepository } from './git-repo.ts'
import type { KbDraftPayload } from './types.ts'

const EXIT_OK = 0
const EXIT_LINT_FAILED = 1
const EXIT_USAGE = 2
const EXIT_INTERNAL = 3

const USAGE = `${CLI_INVOCATION} <search|show|propose> [选项]

search <查询词> [--limit n]
    在已确认基线中做 BM25 检索，按相关度返回最多 n 条（默认 6，上限 20）。

show <编号>
    读取单张卡片及其前后文。编号形如 42、42a、S3。

propose --title <标题> (--content <正文> | --content-file <路径|->)
        [--cues <词1,词2,...>] [--refs <编号1,编号2,...>]
        [--twin-of <主卡编号>] [--mount <结构卡>/<端口>/<一行原因>]...
    提交知识卡草稿。不指定 --mount 时落到苗圃 S0。
    --twin-of 提交的是主卡的同源续卡，复用主卡的结构槽位，不能再指定 --mount。
    正文可从标准输入读：--content-file -。

退出码：0 成功；1 草稿已提交但门禁未通过；2 参数错误或目标不存在；3 内部错误。`

interface ParsedArgs {
  positional: string[]
  flags: Map<string, string[]>
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = []
  const flags = new Map<string, string[]>()
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!
    if (!a.startsWith('--')) {
      positional.push(a)
      continue
    }
    const eq = a.indexOf('=')
    if (eq !== -1) {
      pushFlag(flags, a.slice(2, eq), a.slice(eq + 1))
      continue
    }
    const key = a.slice(2)
    const next = argv[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      pushFlag(flags, key, next)
      i += 1
    } else {
      pushFlag(flags, key, '')
    }
  }
  return { positional, flags }
}

function pushFlag(flags: Map<string, string[]>, key: string, value: string): void {
  const list = flags.get(key)
  if (list) list.push(value)
  else flags.set(key, [value])
}

function one(flags: ParsedArgs, key: string): string | undefined {
  const list = flags.flags.get(key)
  if (!list || list.length === 0) return undefined
  if (list.length > 1) throw new CliUsageError(`--${key} 只能出现一次`)
  const v = list[0]!
  if (!v) throw new CliUsageError(`--${key} 需要一个值`)
  return v
}

function many(flags: ParsedArgs, key: string): string[] {
  return (flags.flags.get(key) ?? []).flatMap((v) =>
    v
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  )
}

function splitList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : undefined
}

class CliUsageError extends Error {}

function fail(message: string, code: number): never {
  process.stderr.write(`${message}\n\n${USAGE}\n`)
  process.exit(code)
}

function readContent(flags: ParsedArgs): string {
  const inline = one(flags, 'content')
  const file = one(flags, 'content-file')
  if (inline !== undefined && file !== undefined) {
    throw new CliUsageError('--content 与 --content-file 只能给一个')
  }
  if (file === '-') {
    return readFileSync(0, 'utf8')
  }
  if (file !== undefined) {
    return readFileSync(file, 'utf8')
  }
  if (inline !== undefined) {
    return inline
  }
  throw new CliUsageError('必须提供 --content 或 --content-file')
}

/** `S3/控制面地址映射欺骗/一行原因` 或 `S3//一行原因`（端口留给苗圃自选） */
function parseMount(raw: string): { structureId: string; portName: string; reason: string } {
  const parts = raw.split('/').map((s) => s.trim())
  if (parts.length !== 3 || !parts[0] || !parts[2]) {
    throw new CliUsageError(`--mount 格式应为 <结构卡>/<端口>/<一行原因>，收到：${raw}`)
  }
  return { structureId: parts[0]!, portName: parts[1]!, reason: parts[2]! }
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return 6
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 1) {
    throw new CliUsageError(`--limit 必须是正整数，收到：${raw}`)
  }
  return Math.min(n, 20)
}

// ---------------------------------------------------------------------------
// 输出
// ---------------------------------------------------------------------------

const SEPARATOR = '────────────────────────────────────────'

function printSearch(result: Awaited<ReturnType<KbRepository['search']>>): void {
  const out: string[] = []
  if (!result.headSha) {
    out.push('知识库尚无已确认基线。')
  } else if (result.snippets.length === 0) {
    out.push('未命中任何卡片。')
  }
  out.push(`查询：${result.query}`)
  out.push(`基线：${result.headSha ?? '（空）'}`)
  out.push(`命中：${result.total} 组`)
  out.push('')

  // 服务端已把全文、续卡、结构定位与引文脉络组装成面向 Agent 的 content，这里不再二次拼接。
  for (const s of result.snippets) {
    out.push(SEPARATOR)
    out.push(
      `[${s.id}] ${s.title}  (${s.kind === 'structure' ? '结构卡' : '知识卡'}, 相关度 ${s.score.toFixed(2)})`,
    )
    if (s.cues.length > 0) out.push(`钩子：${s.cues.join('、')}`)
    out.push('')
    out.push(s.content)
    out.push('')
  }
  process.stdout.write(out.join('\n'))
}

function printShow(detail: Awaited<ReturnType<KbRepository['getCardDetail']>>['card']): void {
  const c = detail
  const out: string[] = []
  out.push(SEPARATOR)
  out.push(`[${c.id}] ${c.title}  (${c.kind === 'structure' ? '结构卡' : '知识卡'}${c.isNursery ? '，苗圃' : ''})`)
  if (c.cues.length > 0) out.push(`钩子：${c.cues.join('、')}`)
  out.push(`文件：${c.filename}`)
  out.push('')
  out.push(c.content)
  if (c.kind === 'structure' && c.ports.length > 0) {
    out.push('')
    out.push('分叉端口：')
    for (const p of c.ports) {
      out.push(`## ${p.name}  (${p.unitCount} 组)`)
      for (const e of p.entries) {
        out.push(`  [${e.targetId}] ${e.title}  ${e.reason}`)
      }
    }
  }
  if (c.twins.length > 0) {
    out.push('')
    out.push('同源续卡：')
    for (const tw of c.twins) {
      out.push(`  [${tw.id}] ${tw.title}`)
      out.push(`    ${firstLine(tw.content)}`)
    }
  }
  if (c.placements.length > 0) {
    out.push('')
    out.push('结构定位：')
    for (const p of c.placements) {
      const trail = p.path.map((a) => `${a.id}:${a.title}`).join(' › ')
      out.push(`  ${trail} # ${p.portName}`)
      out.push(`    入港原因：${p.reason}`)
    }
  }
  if (c.refs.length > 0) {
    out.push('')
    out.push('前序参考：')
    for (const r of c.refs) out.push(`  [${r.id}] ${r.title}`)
  }
  if (c.citedBy.length > 0) {
    out.push('')
    out.push('后继被引：')
    for (const r of c.citedBy) out.push(`  [${r.id}] ${r.title}`)
  }
  out.push('')
  process.stdout.write(out.join('\n'))
}

function firstLine(text: string): string {
  const line = text.split('\n').find((l) => l.trim()) ?? ''
  return line.length > 80 ? `${line.slice(0, 80)}…` : line
}

function printDraft(draft: Awaited<ReturnType<KbRepository['createDraft']>>): void {
  const out: string[] = []
  out.push(`草稿 ${draft.draftId} 已提交：${draft.summaryTitle}`)
  if (draft.lintIssues.length === 0) {
    out.push('门禁通过，等待人工在把关台确认入盒。')
  } else {
    out.push(`门禁未通过，共 ${draft.lintIssues.length} 项，请在确认入盒前修正：`)
    for (const issue of draft.lintIssues) {
      const where = issue.cardId ? `[${issue.cardId}] ` : ''
      out.push(`  ${where}${issue.message}  (${issue.code})`)
    }
  }
  process.stdout.write(out.join('\n') + '\n')
}

// ---------------------------------------------------------------------------
// 命令
// ---------------------------------------------------------------------------

async function cmdSearch(repo: KbRepository, rootDir: string, args: ParsedArgs): Promise<void> {
  const q = args.positional.join(' ').trim()
  if (!q) throw new CliUsageError('search 需要一个查询词')
  printSearch(await repo.search(rootDir, q, parseLimit(one(args, 'limit'))))
}

async function cmdShow(repo: KbRepository, rootDir: string, args: ParsedArgs): Promise<void> {
  if (args.positional.length !== 1) throw new CliUsageError('show 需要恰好一个卡片编号')
  const { card } = await repo.getCardDetail(rootDir, args.positional[0]!)
  printShow(card)
}

async function cmdPropose(repo: KbRepository, rootDir: string, args: ParsedArgs): Promise<void> {
  const title = one(args, 'title')
  if (!title) throw new CliUsageError('必须提供 --title')
  const content = readContent(args)
  const refs = splitList(one(args, 'refs'))
  const cues = splitList(one(args, 'cues'))
  const twinOf = one(args, 'twin-of')
  const mounts = (args.flags.get('mount') ?? []).map(parseMount)

  let payload: KbDraftPayload
  if (twinOf !== undefined) {
    if (mounts.length > 0) {
      throw new CliUsageError('--twin-of 复用主卡的结构槽位，不能再指定 --mount')
    }
    payload = { action: 'create_twin', mainId: twinOf, title, content, cues, refs }
  } else {
    payload = {
      action: 'create_knowledge',
      title,
      content,
      cues,
      refs,
      placements:
        mounts.length > 0
          ? mounts
          : [{ structureId: 'S0', portName: '', reason: '由 CLI 提交，待人工归位' }],
    }
  }

  const draft = await repo.createDraft(rootDir, payload)
  printDraft(draft)
  if (draft.lintIssues.length > 0) process.exit(EXIT_LINT_FAILED)
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
  const [cmd, ...rest] = argv
  if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
    process.stdout.write(USAGE + '\n')
    process.exit(EXIT_OK)
  }
  if (!['search', 'show', 'propose'].includes(cmd)) {
    fail(`未知命令：${cmd}`, EXIT_USAGE)
  }

  const stateDir = process.env.KB_WEB_STATE ?? DEFAULT_STATE_DIR
  const configStore = createKbConfigStore({ stateDir })
  const repo = new KbRepository({ stateDir })

  try {
    const args = parseArgs(rest)
    const { rootDir } = configStore.get()
    if (cmd === 'search') await cmdSearch(repo, rootDir, args)
    else if (cmd === 'show') await cmdShow(repo, rootDir, args)
    else await cmdPropose(repo, rootDir, args)
  } catch (err) {
    if (err instanceof CliUsageError) {
      fail(err.message, EXIT_USAGE)
    }
    if (err instanceof KbRepoError) {
      if (err.status === 404 || err.status === 400) {
        process.stderr.write(`${err.message}\n`)
        process.exit(EXIT_USAGE)
      }
      process.stderr.write(`${err.message}\n`)
      if (err.issues) {
        for (const issue of err.issues) {
          process.stderr.write(`  ${issue.cardId ? `[${issue.cardId}] ` : ''}${issue.message}  (${issue.code})\n`)
        }
      }
      process.exit(err.status === 422 ? EXIT_LINT_FAILED : EXIT_INTERNAL)
    }
    const msg = err instanceof Error ? err.message : String(err)
    process.stderr.write(`内部错误：${msg}\n`)
    process.exit(EXIT_INTERNAL)
  }
}

void main()
