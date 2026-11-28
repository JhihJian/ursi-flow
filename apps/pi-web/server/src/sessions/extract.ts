/**
 * 按日提取：从一个会话文件的字节里取出 cwd、首末消息时间、user 的 prompt 原文、
 * assistant 的回复正文、skills 清单与实际读取的 SKILL.md、以及 LLM 的上下文长度、延迟与 token。
 *
 * 只解码需要的行。会话文件里 toolResult 占约 79% 的字节，对这几项需求一样都用不上，
 * 所以在 Buffer 上按换行切行，看行首决定要不要解码：toolResult 行不解码，user、assistant、
 * system、compaction 行解码并解析，其它行只取 id 与 parentId。提取耗时只随对话字节增长，
 * 不随文件大小增长。
 *
 * 零依赖：只做 Buffer 与 JSON 处理，不做 IO。输入是会话文件的 Buffer，输出是普通对象。
 * 设计与实测见 docs/design/pi-web/DAY-EXTRACT.md。
 */

import type { SkillRef } from '../facts/types.ts'
import { selectBranch } from '../facts/replay.ts'

/** 一次会话的提取结果。 */
export interface DayExtractSession {
  id: string
  cwd: string
  /** fork 出来的会话带父会话 id，调用方自行决定是否去重。 */
  parentSession: string | null
  /** 第一条 user 或 assistant 消息的时刻，epoch 毫秒。 */
  firstMessageAt: number | null
  /** 最后一条 user 或 assistant 消息的时刻，epoch 毫秒。 */
  lastMessageAt: number | null
  /** user 的 prompt 原文，一条消息一项，按顺序。 */
  prompts: string[]
  /** assistant 的回复正文（只有 text 块），一条消息一项，按顺序。 */
  replies: string[]
  skills: {
    /** 重放后的最终 skills 清单，即模型当时看到的。 */
    listed: SkillRef[]
    /** 模型用 read 工具读过的 SKILL.md，去重，按首次读取顺序。 */
    read: string[]
  }
  llm: {
    /** assistant 行数，即请求数。 */
    requests: number
    /** usage 非零的请求数。 */
    sampled: number
    /** usage 为零的请求数（代理不回 usage 时会出现）。 */
    unsampled: number
    /** 只在 sampled 上平均；sampled 为 0 时是 null。 */
    avgContextTokens: number | null
    /** 在全部 requests 上平均；requests 为 0 时是 null。 */
    avgDurationMs: number | null
    totalTokens: number
    totalCostUsd: number
  }
}

const NEWLINE = 0x0a
const SESSION_PREFIX = '{"type":"session"'
const MESSAGE_PREFIX = '{"type":"message"'
const ROLE_KEY = '"message":{"role":"'
/**
 * 行首窗口。要盖住 type、id、parentId（完整 UUID）、timestamp 到 role 值，最坏约 140 字节，
 * 取 192 留余量。窗口里找不到 role 的行回退到完整解析，不静默丢弃。
 */
const HEAD_BYTES = 192
/**
 * 顶级键 id 与 parentId 的紧邻结构。嵌套对象里不会有恰好相邻的这两个键，整行取最后一次匹配即可。
 * custom_message 的 content 与 compaction 的 summary（可达几十 KB）排在这两个键前面，
 * 所以这两类行不能只看行首。
 */
const ID_THEN_PARENT = /,"id":"([^"]{1,36})","parentId":(null|"[^"]{1,36}")/g
const SKILL_NAME_TAG = /<name>([\s\S]*?)<\/name>/
const SKILL_LOCATION_TAG = /<location>([\s\S]*?)<\/location>/
const SKILL_ENTRY = /<skill\b([^>]*)>([\s\S]*?)<\/skill>/g

type Row = Record<string, any>

/** 一行的位置与从行首看出的类别。 */
interface Line {
  start: number
  end: number
  id: string | null
  parentId: string | null
  /** message 行的角色；非 message 行为 null。 */
  role: string | null
  /** 非 message 行的 type；message 行为 'message'。 */
  type: string
}

/** 按换行切出每行的 [start, end)，不解码。文件末尾没有换行也能切出最后一行。 */
export function splitLines(buffer: Buffer): Array<[number, number]> {
  const lines: Array<[number, number]> = []
  let start = 0
  while (start < buffer.length) {
    const newline = buffer.indexOf(NEWLINE, start)
    const end = newline < 0 ? buffer.length : newline
    lines.push([start, end])
    start = end + 1
  }
  return lines
}

function parseJson(text: string): Row | null {
  try {
    const row = JSON.parse(text)
    return row && typeof row === 'object' && !Array.isArray(row) ? (row as Row) : null
  } catch {
    return null
  }
}

/** 文本块拼接。content 允许是字符串或块数组，thinking 与 image 不计入。 */
function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  let out = ''
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      out += block.text
    }
  }
  return out
}

/** message 行：id 与 parentId 紧邻 type，在行首窗口内。 */
function idsFromHead(head: string): { id: string | null; parentId: string | null } {
  const id = /"id":"([^"]+)"/.exec(head)?.[1] ?? null
  const parent = /"parentId":(?:"([^"]+)"|null)/.exec(head)
  return { id, parentId: parent ? (parent[1] ?? null) : null }
}

function idsFromFullLine(text: string): { id: string | null; parentId: string | null } {
  let id: string | null = null
  let parentId: string | null = null
  for (const match of text.matchAll(ID_THEN_PARENT)) {
    id = match[1]
    parentId = match[2] === 'null' ? null : match[2].slice(1, -1)
  }
  return { id, parentId }
}

/**
 * 提取。坏行跳过，不抛错。
 */
export function extractSession(buffer: Buffer): DayExtractSession {
  const lines = splitLines(buffer)
  const meta: Line[] = []
  let cwd = ''
  let parentSession: string | null = null
  let id = ''

  for (const [start, end] of lines) {
    if (end === start) continue
    const head = buffer.toString('utf8', start, Math.min(end, start + HEAD_BYTES))
    if (head.startsWith(SESSION_PREFIX)) {
      const header = parseJson(buffer.toString('utf8', start, end))
      if (header) {
        cwd = typeof header.cwd === 'string' ? header.cwd : ''
        parentSession = typeof header.parentSession === 'string' ? header.parentSession : null
        id = typeof header.id === 'string' ? header.id : ''
      }
      continue
    }
    if (!head.startsWith(MESSAGE_PREFIX)) {
      const type = /^\{"type":"([a-z_]+)"/.exec(head)?.[1] ?? ''
      // custom_message 与 compaction 的 id 不在行首，要全行；其余在行首窗口内。
      const ids =
        type === 'custom_message' || type === 'compaction'
          ? idsFromFullLine(buffer.toString('utf8', start, end))
          : idsFromHead(head)
      meta.push({ start, end, id: ids.id, parentId: ids.parentId, role: null, type })
      continue
    }
    const roleAt = head.indexOf(ROLE_KEY)
    if (roleAt < 0) {
      // 窗口没盖住 role：整行解析一次，按解析结果归类。
      const row = parseJson(buffer.toString('utf8', start, end))
      const message = row?.message
      meta.push({
        start,
        end,
        id: typeof row?.id === 'string' ? row.id : null,
        parentId: typeof row?.parentId === 'string' ? row.parentId : null,
        role: typeof message?.role === 'string' ? message.role : null,
        type: 'message',
      })
      continue
    }
    const roleStart = roleAt + ROLE_KEY.length
    const role = head.slice(roleStart, head.indexOf('"', roleStart))
    const ids = idsFromHead(head)
    meta.push({ start, end, id: ids.id, parentId: ids.parentId, role, type: 'message' })
  }

  const onBranch = new Set(selectBranch(meta))

  const result: DayExtractSession = {
    id,
    cwd,
    parentSession,
    firstMessageAt: null,
    lastMessageAt: null,
    prompts: [],
    replies: [],
    skills: { listed: [], read: [] },
    llm: { requests: 0, sampled: 0, unsampled: 0, avgContextTokens: null, avgDurationMs: null, totalTokens: 0, totalCostUsd: 0 },
  }
  let listedSection: string | null = null
  let contextSum = 0
  let durationSum = 0
  const readSkills = new Set<string>()

  for (let index = 0; index < meta.length; index += 1) {
    if (!onBranch.has(index)) continue
    const line = meta[index]
    if (line.role === 'toolResult') continue
    const needsParse =
      line.role === 'user' || line.role === 'assistant' || line.role === 'system' || line.type === 'compaction'
    if (!needsParse) continue
    const row = parseJson(buffer.toString('utf8', line.start, line.end))
    if (!row) continue
    const message = row.message

    if (!message) {
      if (row.type === 'compaction') {
        const snapshot = row.systemMessage
        if (snapshot && typeof snapshot === 'object' && typeof snapshot.sections?.skills === 'string') {
          listedSection = snapshot.sections.skills
        }
      }
      continue
    }

    const stamp =
      typeof message.timestamp === 'number'
        ? message.timestamp
        : Date.parse(row.timestamp)

    if (message.role === 'system') {
      if (typeof message.sections?.skills === 'string') listedSection = message.sections.skills
      continue
    }

    const at = Number.isFinite(stamp) ? stamp : null
    if (message.role === 'user') {
      result.prompts.push(textOf(message.content))
      if (result.firstMessageAt === null) result.firstMessageAt = at
      result.lastMessageAt = at
      continue
    }

    if (message.role === 'assistant') {
      if (result.firstMessageAt === null) result.firstMessageAt = at
      result.lastMessageAt = at
      const text = textOf(message.content)
      if (text) result.replies.push(text)
      if (Array.isArray(message.content)) {
        for (const block of message.content) {
          const path = block?.type === 'toolCall' && block.name === 'read' ? block.arguments?.path : undefined
          if (typeof path === 'string' && path.endsWith('SKILL.md')) readSkills.add(path)
        }
      }
      const llm = result.llm
      llm.requests += 1
      const usage = message.usage
      if (usage && typeof usage === 'object' && usage.totalTokens > 0) {
        llm.sampled += 1
        contextSum += (usage.input || 0) + (usage.cacheRead || 0) + (usage.cacheWrite || 0)
        llm.totalTokens += usage.totalTokens || 0
        llm.totalCostUsd += usage.cost?.total || 0
      } else {
        llm.unsampled += 1
      }
      if (typeof message.durationMs === 'number') durationSum += message.durationMs
    }
  }

  result.skills.listed = parseListedSkills(listedSection ?? undefined)
  result.skills.read = [...readSkills]
  if (result.llm.sampled > 0) result.llm.avgContextTokens = contextSum / result.llm.sampled
  if (result.llm.requests > 0) result.llm.avgDurationMs = durationSum / result.llm.requests
  return result
}

/**
 * 从提示词 skills 分区解析出清单，与 facts/replay.ts 同款：嵌套标签式与属性式写法都认。
 */
function parseListedSkills(section: string | undefined): SkillRef[] {
  if (!section) return []
  const skills: SkillRef[] = []
  for (const match of section.matchAll(SKILL_ENTRY)) {
    const attributes = match[1] ?? ''
    const body = match[2] ?? ''
    const name = SKILL_NAME_TAG.exec(body)?.[1].trim() ?? /\bname="([^"]*)"/.exec(attributes)?.[1]
    if (!name) continue
    skills.push({ name, location: SKILL_LOCATION_TAG.exec(body)?.[1].trim() ?? '' })
  }
  return skills
}
