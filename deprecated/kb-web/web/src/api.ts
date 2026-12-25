import type {
  CardDetailResponse,
  CardsListResponse,
  CheckResponse,
  CommitRequest,
  CommitResponse,
  ConfigResponse,
  KbIssue,
  SearchResponse,
} from './types'

interface ApiErrorPayload {
  error?: {
    code?: string
    message?: string
    issues?: KbIssue[]
  }
}

export class KbApiError extends Error {
  readonly status: number
  readonly code: string
  readonly issues: KbIssue[]

  constructor(status: number, code: string, message: string, issues: KbIssue[] = []) {
    super(message)
    this.name = 'KbApiError'
    this.status = status
    this.code = code
    this.issues = issues
  }
}

/**
 * 规范化接口基址：默认 `/api`，剔除末尾多余斜杠，避免拼出 `/api/api`。
 */
export function normalizeApiBaseUrl(apiBaseUrl?: string): string {
  const trimmed = apiBaseUrl?.trim()
  if (!trimmed) return '/api'
  const normalized = trimmed.replace(/\/+$/, '')
  return normalized || '/api'
}

export interface KbClient {
  readonly baseUrl: string
  getConfig: () => Promise<ConfigResponse>
  setConfig: (locationUri: string) => Promise<ConfigResponse>
  initRepo: () => Promise<ConfigResponse>
  listCards: () => Promise<CardsListResponse>
  getCard: (id: string) => Promise<CardDetailResponse>
  search: (query: string, limit?: number) => Promise<SearchResponse>
  check: () => Promise<CheckResponse>
  commit: (payload: CommitRequest) => Promise<CommitResponse>
}

export function createKbClient(apiBaseUrl?: string): KbClient {
  const baseUrl = normalizeApiBaseUrl(apiBaseUrl)

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${baseUrl}${path}`, {
      headers: {
        'Content-Type': 'application/json',
        ...init?.headers,
      },
      ...init,
    })

    const text = await res.text()
    let data: unknown = null
    if (text) {
      try {
        data = JSON.parse(text)
      } catch {
        data = null
      }
    }

    if (!res.ok) {
      const errObj = (data as ApiErrorPayload | null)?.error
      const code = errObj?.code ?? `HTTP_${res.status}`
      const message = errObj?.message ?? `请求失败（HTTP ${res.status}）`
      const issues = Array.isArray(errObj?.issues) ? errObj.issues : []
      throw new KbApiError(res.status, code, message, issues)
    }

    return data as T
  }

  return {
    baseUrl,
    getConfig: () => request<ConfigResponse>('/config'),
    setConfig: (locationUri: string) =>
      request<ConfigResponse>('/config', {
        method: 'PUT',
        body: JSON.stringify({ locationUri }),
      }),
    initRepo: () =>
      request<ConfigResponse>('/init', {
        method: 'POST',
      }),
    listCards: () => request<CardsListResponse>('/cards'),
    getCard: (id: string) => {
      const trimmed = id.trim()
      if (!trimmed) {
        return Promise.reject(new KbApiError(400, 'E_INVALID_CARD_ID', '卡片编号不能为空'))
      }
      return request<CardDetailResponse>(`/cards/${encodeURIComponent(trimmed)}`)
    },
    search: (query: string, limit = 10) => {
      const params = new URLSearchParams()
      params.set('q', query)
      params.set('limit', String(limit))
      return request<SearchResponse>(`/search?${params.toString()}`)
    },
    check: () => request<CheckResponse>('/check'),
    commit: (payload: CommitRequest) =>
      request<CommitResponse>('/commit', {
        method: 'POST',
        body: JSON.stringify(payload),
      }),
  }
}
