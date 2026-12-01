import type {
  ActionInput,
  EntityCard,
  EntityListFilter,
  EntityMeta,
  EntityResolveResult,
  EntityUri,
  ItemActionReceipt,
} from '@ursi/entity'
import type {
  KbCardDetail,
  KbCardKind,
  KbCardSummary,
  KbDraftPayload,
  KbDraftRecord,
  KbForestNode,
  KbLintIssue,
  KbOverviewResponse,
  KbSearchSnippet,
} from './types'

export class KbApiError extends Error {
  readonly status: number
  readonly code: string
  readonly issues?: KbLintIssue[]

  constructor(status: number, code: string, message: string, issues?: KbLintIssue[]) {
    super(message)
    this.status = status
    this.code = code
    this.issues = issues
  }
}

export function createKbApiClient(apiBaseUrl = '/api') {
  const base = (apiBaseUrl || '/api').replace(/\/+$/, '')

  async function request<T>(pathWithQuery: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${pathWithQuery}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    })
    const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const errObj = (payload?.error ?? {}) as {
        code?: string
        message?: string
        issues?: KbLintIssue[]
      }
      throw new KbApiError(
        res.status,
        errObj.code ?? 'http_error',
        errObj.message ?? `请求失败 (${res.status})`,
        errObj.issues,
      )
    }
    return payload as T
  }

  return {
    getOverview(): Promise<KbOverviewResponse> {
      return request<KbOverviewResponse>('/overview')
    },

    updateConfig(kbHome: string): Promise<{
      kbHome: string
      rootDir: string
      headSha: string | null
    }> {
      return request('/config', {
        method: 'PUT',
        body: JSON.stringify({ kbHome }),
      })
    },

    getForest(): Promise<{
      headSha: string | null
      roots: KbForestNode[]
      nursery: KbForestNode | null
    }> {
      return request('/forest')
    },

    listCards(params?: {
      kind?: KbCardKind
      q?: string
      sort?: 'id' | 'cited'
    }): Promise<{
      headSha: string | null
      total: number
      cards: KbCardSummary[]
    }> {
      const qs = new URLSearchParams()
      if (params?.kind) qs.set('kind', params.kind)
      if (params?.q) qs.set('q', params.q)
      if (params?.sort) qs.set('sort', params.sort)
      const qStr = qs.toString()
      return request(`/cards${qStr ? `?${qStr}` : ''}`)
    },

    getCard(id: string): Promise<{ headSha: string; card: KbCardDetail }> {
      return request(`/cards/${encodeURIComponent(id)}`)
    },

    deleteCard(id: string): Promise<{ ok: true; headSha: string; deletedId: string }> {
      return request(`/cards/${encodeURIComponent(id)}`, { method: 'DELETE' })
    },

    search(params: { query: string; limit?: number }): Promise<{
      headSha: string | null
      query: string
      total: number
      snippets: KbSearchSnippet[]
    }> {
      const qs = new URLSearchParams({ q: params.query })
      if (params.limit !== undefined) qs.set('limit', String(params.limit))
      return request(`/search?${qs.toString()}`)
    },

    createDraft(payload: KbDraftPayload): Promise<{ draft: KbDraftRecord }> {
      return request('/drafts', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
    },

    getDraft(draftId: string): Promise<{ draft: KbDraftRecord }> {
      return request(`/drafts/${encodeURIComponent(draftId)}`)
    },

    updateDraft(draftId: string, payload: KbDraftPayload): Promise<{ draft: KbDraftRecord }> {
      return request(`/drafts/${encodeURIComponent(draftId)}`, {
        method: 'PUT',
        body: JSON.stringify(payload),
      })
    },

    discardDraft(draftId: string): Promise<{ ok: true; draftId: string }> {
      return request(`/drafts/${encodeURIComponent(draftId)}`, {
        method: 'DELETE',
      })
    },

    approveDraft(
      draftId: string,
      message?: string,
    ): Promise<{
      ok: true
      headSha: string
      primaryId: string
      committedFiles: string[]
    }> {
      return request(`/drafts/${encodeURIComponent(draftId)}/approve`, {
        method: 'POST',
        body: JSON.stringify(message ? { message } : {}),
      })
    },

    entityMeta(): Promise<EntityMeta> {
      return request('/entity/meta')
    },

    entityObjects(filter?: EntityListFilter): Promise<EntityCard[]> {
      const qs = new URLSearchParams()
      if (filter?.status) {
        const statuses = Array.isArray(filter.status) ? filter.status : [filter.status]
        for (const s of statuses) qs.append('status', s)
      }
      if (filter?.locationUri) qs.set('locationUri', filter.locationUri)
      if (filter?.query) qs.set('query', filter.query)
      if (filter?.limit !== undefined) qs.set('limit', String(filter.limit))
      const queryStr = qs.toString()
      return request(`/entity/objects${queryStr ? `?${queryStr}` : ''}`)
    },

    entityResolve(uris: EntityUri[]): Promise<EntityResolveResult> {
      return request('/entity/resolve', {
        method: 'POST',
        body: JSON.stringify({ uris }),
      })
    },

    entityQuery(
      input: ActionInput<{ query: string; limit?: number }>,
    ): Promise<
      ItemActionReceipt<{
        headSha: string | null
        query: string
        total: number
        snippets: KbSearchSnippet[]
      }>
    > {
      return request('/entity/query', {
        method: 'POST',
        body: JSON.stringify(input),
      })
    },
  }
}

export type KbApiClient = ReturnType<typeof createKbApiClient>
