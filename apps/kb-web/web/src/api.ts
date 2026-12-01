import type {
  KbCatalogItem,
  KbCatalogQueryParams,
  KbDocItem,
  KbEntryDetail,
  KbGitRemoteStatus,
  KbOverviewResponse,
  KbPullRequestDetail,
  KbPullRequestSummary,
  KbSearchSnippet,
} from './types'

export class KbApiError extends Error {
  readonly status: number
  readonly code: string
  readonly issues?: Array<{ code: string; message: string; line?: number }>

  constructor(
    status: number,
    code: string,
    message: string,
    issues?: Array<{ code: string; message: string; line?: number }>,
  ) {
    super(message)
    this.status = status
    this.code = code
    this.issues = issues
  }
}

export function createKbApiClient(apiBaseUrl = '') {
  const base = apiBaseUrl.replace(/\/+$/, '')

  async function request<T>(pathWithQuery: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${base}${pathWithQuery}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    })
    const payload = (await res.json().catch(() => ({}))) as Record<string, any>
    if (!res.ok) {
      const errObj = payload?.error
      throw new KbApiError(
        res.status,
        errObj?.code ?? 'http_error',
        errObj?.message ?? `请求失败 (${res.status})`,
        errObj?.issues,
      )
    }
    return payload as T
  }

  return {
    getOverview(): Promise<KbOverviewResponse> {
      return request<KbOverviewResponse>('/api/overview')
    },

    updateConfig(
      kbHome: string,
      cloneUrl?: string,
    ): Promise<{ kbHome: string; rootDir: string; headSha: string | null }> {
      return request('/api/config', {
        method: 'PUT',
        body: JSON.stringify(cloneUrl ? { kbHome, cloneUrl } : { kbHome }),
      })
    },

    getRemoteStatus(): Promise<KbGitRemoteStatus> {
      return request<KbGitRemoteStatus>('/api/git/remote')
    },

    bindRemote(remoteUrl: string): Promise<{ ok: true; remoteUrl: string }> {
      return request('/api/git/remote', {
        method: 'POST',
        body: JSON.stringify({ remoteUrl }),
      })
    },

    pullMain(): Promise<{ ok: true; headSha: string | null; output: string }> {
      return request('/api/git/pull', { method: 'POST' })
    },

    listPrs(): Promise<{
      ghAvailable: boolean
      ghAuthenticated: boolean
      prs: KbPullRequestSummary[]
      message?: string
    }> {
      return request('/api/prs')
    },

    getPrDetail(prNumber: number): Promise<KbPullRequestDetail> {
      return request<KbPullRequestDetail>(`/api/prs/${prNumber}`)
    },

    mergePr(prNumber: number): Promise<{ ok: true; prNumber: number; headSha: string | null }> {
      return request(`/api/prs/${prNumber}/merge`, { method: 'POST' })
    },

    closePr(prNumber: number): Promise<{ ok: true; prNumber: number }> {
      return request(`/api/prs/${prNumber}/close`, { method: 'POST' })
    },

    preparePrWorktree(prNumber: number): Promise<{ worktreePath: string; branch: string }> {
      return request(`/api/prs/${prNumber}/worktree`, { method: 'POST' })
    },

    cleanupPrWorktree(prNumber: number): Promise<{ ok: true; prNumber: number }> {
      return request(`/api/prs/${prNumber}/worktree`, { method: 'DELETE' })
    },

    getEntry(path: string): Promise<KbEntryDetail> {
      const qs = new URLSearchParams({ path })
      return request<KbEntryDetail>(`/api/entry?${qs.toString()}`)
    },

    saveEntry(input: {
      path: string
      content: string
      commit?: boolean
      message?: string
    }): Promise<KbEntryDetail> {
      return request<KbEntryDetail>('/api/entry', {
        method: 'PUT',
        body: JSON.stringify(input),
      })
    },

    deleteEntry(
      path: string,
      commit = false,
    ): Promise<{ ok: true; path: string; committed: boolean; headSha: string | null }> {
      const qs = new URLSearchParams({ path, commit: commit ? 'true' : 'false' })
      return request(`/api/entry?${qs.toString()}`, { method: 'DELETE' })
    },

    approveChanges(
      pathOrPaths: string | string[],
      message?: string,
    ): Promise<{ ok: true; headSha: string; committedPaths: string[] }> {
      const body = Array.isArray(pathOrPaths)
        ? { paths: pathOrPaths, message }
        : { path: pathOrPaths, message }
      return request('/api/changes/approve', {
        method: 'POST',
        body: JSON.stringify(body),
      })
    },

    discardChanges(path: string): Promise<{ ok: true; path: string }> {
      return request('/api/changes/discard', {
        method: 'POST',
        body: JSON.stringify({ path }),
      })
    },

    queryCatalog(params?: KbCatalogQueryParams): Promise<{
      headSha: string | null
      total: number
      entries: KbCatalogItem[]
    }> {
      const qs = new URLSearchParams()
      if (params?.kind) qs.set('kind', params.kind)
      if (params?.tags?.length) {
        qs.set('tag', params.tags.join(','))
      }
      if (params?.match) qs.set('match', params.match)
      if (params?.prefix) qs.set('prefix', params.prefix)
      if (params?.q) qs.set('q', params.q)
      const queryStr = qs.toString()
      return request(`/api/catalog${queryStr ? `?${queryStr}` : ''}`)
    },

    readDocs(paths: string[]): Promise<{
      headSha: string | null
      docs: KbDocItem[]
      missing: string[]
    }> {
      const qs = new URLSearchParams()
      for (const p of paths) {
        qs.append('path', p)
      }
      return request(`/api/docs?${qs.toString()}`)
    },

    search(params: { query: string; limit?: number }): Promise<{
      headSha: string | null
      query: string
      total: number
      snippets: KbSearchSnippet[]
    }> {
      const qs = new URLSearchParams({ q: params.query })
      if (params.limit !== undefined) qs.set('limit', String(params.limit))
      return request(`/api/search?${qs.toString()}`)
    },
  }
}

export type KbApiClient = ReturnType<typeof createKbApiClient>
