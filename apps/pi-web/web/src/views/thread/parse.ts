import { parsePiJsonl } from 'pi-agent-trajectory-viewer'

export type Parsed = { ok: true; value: ReturnType<typeof parsePiJsonl> } | { ok: false; message: string }

/** 文本解析成轨迹；解析失败不抛，交给页面显示原因。 */
export function parseTranscript(text: string): Parsed {
  try {
    return { ok: true, value: parsePiJsonl(text) }
  } catch (failure) {
    return { ok: false, message: failure instanceof Error ? failure.message : String(failure) }
  }
}

/** 库没带类型声明，rows 就是 JSONL 行；这里只认用户消息行的最小结构。 */
interface UserRow {
  type?: string
  message?: { role?: string; content?: unknown }
}

/** 轨迹里第一条用户消息的文本，截到与列表行同一长度。 */
export function firstUserText(parsed: Parsed | null): string | null {
  if (!parsed?.ok) return null
  const first = (parsed.value.rows as UserRow[]).find((row) => {
    if (row.type !== 'message' || row.message?.role !== 'user') return false
    return typeof userText(row.message.content) === 'string'
  })
  const text = first ? userText(first.message!.content) : null
  if (!text) return null
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 80 ? `${flat.slice(0, 80).trimEnd()}…` : flat
}

/** 用户消息正文是字符串或内容块数组，块数组只取文本块。 */
function userText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const text = content
    .filter(
      (block): block is { type: string; text: string } =>
        typeof block === 'object' &&
        block !== null &&
        (block as { type?: string }).type === 'text' &&
        typeof (block as { text?: unknown }).text === 'string',
    )
    .map((block) => block.text)
    .join(' ')
  return text || null
}
