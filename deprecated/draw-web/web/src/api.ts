/**
 * draw-web 的接口客户端：集合与画布的增删改查。
 *
 * 服务端只有一个事实源（工作台的 sqlite 库），前端不缓存本地副本，
 * 每次改动都回读服务端返回值，避免两份列表慢慢漂移。
 */

export interface DrawCollection {
  id: string
  name: string
  description: string
  createdAt: string
  updatedAt: string
  /** 该集合下的画布数，由服务端聚合。 */
  boardCount: number
}

export interface DrawBoardSummary {
  id: string
  collectionId: string
  title: string
  elementCount: number
  createdAt: string
  updatedAt: string
}

export interface DrawBoard extends DrawBoardSummary {
  /** Excalidraw 场景 JSON 文本。 */
  scene: string
}

export class DrawApiError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export interface DrawApi {
  baseUrl: string
  listCollections: () => Promise<DrawCollection[]>
  createCollection: (input: { name: string; description?: string }) => Promise<DrawCollection>
  updateCollection: (
    id: string,
    patch: { name?: string; description?: string },
  ) => Promise<DrawCollection>
  deleteCollection: (id: string, cascade: boolean) => Promise<void>
  listBoards: () => Promise<DrawBoardSummary[]>
  getBoard: (id: string) => Promise<DrawBoard>
  createBoard: (input: {
    collectionId: string
    title: string
    scene?: string
    elementCount?: number
  }) => Promise<DrawBoard>
  updateBoard: (
    id: string,
    patch: { title?: string; collectionId?: string; scene?: string; elementCount?: number },
  ) => Promise<DrawBoard>
  deleteBoard: (id: string) => Promise<void>
}

export function createDrawApi(apiBaseUrl: string): DrawApi {
  const base = (apiBaseUrl || '/api/draw-web').replace(/\/+$/, '')

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    })
    const text = await res.text()
    const data = text ? (JSON.parse(text) as unknown) : null
    if (!res.ok) {
      const error = data as { error?: { code?: string; message?: string } } | null
      throw new DrawApiError(
        res.status,
        error?.error?.code ?? 'unknown',
        error?.error?.message ?? `draw-web 请求失败 (${res.status})`,
      )
    }
    return data as T
  }

  const enc = encodeURIComponent

  return {
    baseUrl: base,
    listCollections: () =>
      request<{ collections: DrawCollection[] }>('/collections').then((r) => r.collections),
    createCollection: (input) =>
      request<DrawCollection>('/collections', { method: 'POST', body: JSON.stringify(input) }),
    updateCollection: (id, patch) =>
      request<DrawCollection>(`/collections/${enc(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    deleteCollection: async (id, cascade) => {
      await request(`/collections/${enc(id)}${cascade ? '?cascade=1' : ''}`, { method: 'DELETE' })
    },
    listBoards: () => request<{ boards: DrawBoardSummary[] }>('/boards').then((r) => r.boards),
    getBoard: (id) => request<DrawBoard>(`/boards/${enc(id)}`),
    createBoard: (input) =>
      request<DrawBoard>('/boards', { method: 'POST', body: JSON.stringify(input) }),
    updateBoard: (id, patch) =>
      request<DrawBoard>(`/boards/${enc(id)}`, { method: 'PATCH', body: JSON.stringify(patch) }),
    deleteBoard: async (id) => {
      await request(`/boards/${enc(id)}`, { method: 'DELETE' })
    },
  }
}

/** 新建画布时按序号自动命名，避开同一集合里已有的同名。 */
export function defaultBoardTitle(existing: Array<{ title: string }>): string {
  const used = new Set(existing.map((board) => board.title))
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `未命名画布 ${index}`
    if (!used.has(candidate)) return candidate
  }
  return `未命名画布 ${Date.now()}`
}
