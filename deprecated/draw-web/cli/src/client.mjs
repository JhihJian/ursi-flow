/**
 * draw-web HTTP 客户端：自动兼容工作台前缀（/api/draw-web）与独立服务前缀（/api）。
 */

export const DEFAULT_DRAW_URL =
  process.env.DRAW_WEB_URL ?? 'http://192.168.1.136:8095/api/draw-web'

export class DrawClientError extends Error {
  constructor(status, code, message) {
    super(message)
    this.status = status
    this.code = code
  }
}

function trimTrailingSlash(url) {
  return url.replace(/\/+$/, '')
}

async function requestJson(baseUrl, path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  })
  const text = await res.text()
  let data = null
  if (text) {
    try {
      data = JSON.parse(text)
    } catch {
      data = text
    }
  }
  if (!res.ok) {
    const err = data && typeof data === 'object' ? data.error : null
    throw new DrawClientError(
      res.status,
      err?.code ?? 'http_error',
      err?.message ?? `HTTP ${res.status}: ${typeof data === 'string' ? data : res.statusText}`,
    )
  }
  return data
}

/**
 * 若传入根地址（如 http://192.168.1.136:8095），自动探测 `/api/draw-web` 与 `/api`。
 */
export async function resolveBaseUrl(rawUrl = DEFAULT_DRAW_URL) {
  const clean = trimTrailingSlash(rawUrl)
  if (/\/api(\/draw-web)?$/.test(clean)) return clean

  for (const suffix of ['/api/draw-web', '/api']) {
    try {
      const data = await requestJson(`${clean}${suffix}`, '/health')
      if (data && typeof data === 'object' && 'ok' in data && 'dbPath' in data) {
        return `${clean}${suffix}`
      }
    } catch {
      // 继续尝试下一个前缀
    }
  }
  return `${clean}/api/draw-web`
}

export function createDrawClient(baseUrl) {
  const apiBase = trimTrailingSlash(baseUrl)
  return {
    baseUrl: apiBase,
    health: () => requestJson(apiBase, '/health'),
    listCollections: async () => (await requestJson(apiBase, '/collections')).collections,
    createCollection: (name, description = '') =>
      requestJson(apiBase, '/collections', {
        method: 'POST',
        body: JSON.stringify({ name, description }),
      }),
    updateCollection: (id, patch) =>
      requestJson(apiBase, `/collections/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    deleteCollection: (id, cascade = false) =>
      requestJson(
        apiBase,
        `/collections/${encodeURIComponent(id)}${cascade ? '?cascade=1' : ''}`,
        { method: 'DELETE' },
      ),
    listBoards: async (collectionId) => {
      const qs = collectionId ? `?collectionId=${encodeURIComponent(collectionId)}` : ''
      return (await requestJson(apiBase, `/boards${qs}`)).boards
    },
    getBoard: (id) => requestJson(apiBase, `/boards/${encodeURIComponent(id)}`),
    createBoard: (input) =>
      requestJson(apiBase, '/boards', {
        method: 'POST',
        body: JSON.stringify(input),
      }),
    updateBoard: (id, patch) =>
      requestJson(apiBase, `/boards/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    deleteBoard: (id) =>
      requestJson(apiBase, `/boards/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      }),
  }
}
