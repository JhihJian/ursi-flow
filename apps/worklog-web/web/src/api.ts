import type { WorklogCheckReport, WorklogDetail, WorklogSummary } from './types.ts'

export interface WorklogListResponse {
  dir: string
  items: WorklogSummary[]
  projects: string[]
}

export interface WorklogFileResponse {
  path: string
  content: string
}

function joinUrl(base: string, pathname: string): string {
  const cleanBase = base.replace(/\/+$/, '')
  return `${cleanBase}${pathname}`
}

async function fetchJson<T>(url: string): Promise<T> {
  const res = await fetch(url)
  if (!res.ok) {
    let message = `请求失败 (${res.status})`
    try {
      const data = (await res.json()) as {
        error?: string | { code?: string; message?: string }
        message?: string
      }
      if (typeof data.error === 'string') {
        message = data.error
      } else if (data.error?.message) {
        message = data.error.message
      } else if (data.message) {
        message = data.message
      }
    } catch {
      // ignore
    }
    throw new Error(message)
  }
  return (await res.json()) as T
}

export function createWorklogApi(baseUrl = '') {
  return {
    list(params?: { q?: string; project?: string; status?: string; date?: string }) {
      const qs = new URLSearchParams()
      if (params?.q) qs.set('q', params.q)
      if (params?.project) qs.set('project', params.project)
      if (params?.status) qs.set('status', params.status)
      if (params?.date) qs.set('date', params.date)
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      return fetchJson<WorklogListResponse>(joinUrl(baseUrl, `/api/worklogs${suffix}`))
    },
    detail(id: string) {
      return fetchJson<WorklogDetail>(joinUrl(baseUrl, `/api/worklogs/${encodeURIComponent(id)}`))
    },
    file(id: string, relPath: string) {
      const qs = new URLSearchParams({ path: relPath })
      return fetchJson<WorklogFileResponse>(
        joinUrl(baseUrl, `/api/worklogs/${encodeURIComponent(id)}/file?${qs.toString()}`),
      )
    },
    check() {
      return fetchJson<WorklogCheckReport>(joinUrl(baseUrl, '/api/check'))
    },
  }
}
