import type http from 'node:http'

/** JSON 响应：统一 `no-store`，避免浏览器缓存住接口结果。 */
export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

/**
 * 错误响应：固定 `{ error: { code, message } }` 形状，各模块的调用方只需认这一种。
 * `details` 为空时不写该字段，避免把 `{}` 混进前端契约。
 */
export function sendError(
  res: http.ServerResponse,
  status: number,
  code: string,
  message: string,
  details: Record<string, unknown> = {},
): void {
  sendJson(res, status, {
    error: { code, message, ...(Object.keys(details).length > 0 ? { details } : {}) },
  })
}

/**
 * 读请求体：超过上限立刻抛错，让调用方回 413，不要先读完整份再判断。
 * 上限按调用方的业务定，路由层不猜。
 */
export async function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buffer = chunk as Buffer
    total += buffer.length
    if (total > limit) throw new Error(`请求体超过 ${limit} 字节`)
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * 读 JSON 请求体：空体当 `{}`，不是合法 JSON 时抛 `SyntaxError`，
 * 让调用方按自己的错误类型回 400。
 */
export async function readJsonBody<T>(req: http.IncomingMessage, limit: number): Promise<T> {
  const raw = (await readBody(req, limit)).trim()
  if (!raw) return {} as T
  return JSON.parse(raw) as T
}
