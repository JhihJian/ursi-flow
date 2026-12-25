export interface PaneOptionDef {
  key: string
  label: string
  placeholder?: string
}

export interface PaneConfigSummary {
  id: string
  label: string
  prefix: string
  options: PaneOptionDef[]
}

export interface PaneSessionEntity {
  id: string
  configId: string
  prefix: string
  locationUri: string
  cwd: string
  projectName: string
  cmd: string
  status: 'running' | 'idle'
  title: string
  tmuxSession: string
  tmuxPane: string
  panePid: number
}

export interface PaneSseMessage {
  type: 'snapshot' | 'delta'
  revision?: number
  panes?: PaneSessionEntity[]
  upserted?: PaneSessionEntity[]
  removed?: string[]
}

export function createPaneApi(baseUrl = '') {
  const prefix = baseUrl.replace(/\/+$/, '')

  async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(`${prefix}${path}`, init)
    if (!res.ok) {
      const body = await res.json().catch(() => ({}))
      throw new Error((body as { error?: string }).error || `请求失败（${res.status}）`)
    }
    return res.json() as Promise<T>
  }

  return {
    listConfigs: () => request<{ configs: PaneConfigSummary[] }>('/api/pane-configs').then((r) => r.configs),
    listPanes: () => request<{ panes: PaneSessionEntity[] }>('/api/panes').then((r) => r.panes),
    syncPanes: () => request<{ ok: boolean; panes: PaneSessionEntity[] }>('/api/panes/sync', { method: 'POST' }),
    killPane: (id: string, configId?: string, cwd?: string) => {
      const qs = new URLSearchParams()
      if (configId) qs.set('config', configId)
      if (cwd) qs.set('cwd', cwd)
      const q = qs.toString()
      return request<{ id: string; killed: boolean }>(
        `/api/panes/${encodeURIComponent(id)}${q ? `?${q}` : ''}`,
        { method: 'DELETE' },
      )
    },
    eventsUrl: () => `${prefix}/api/panes/events`,
    terminalWsUrl: (
      id: string,
      params: {
        configId: string
        cwd: string
        cols?: number
        rows?: number
        isNew?: boolean
        resizeMode?: 'auto' | 'mirror' | 'claim'
        options?: Record<string, string>
      },
    ) => {
      const qs = new URLSearchParams({ config: params.configId, cwd: params.cwd })
      if (params.cols) qs.set('cols', String(params.cols))
      if (params.rows) qs.set('rows', String(params.rows))
      if (params.isNew) qs.set('new', '1')
      if (params.resizeMode) qs.set('resizeMode', params.resizeMode)
      for (const [k, v] of Object.entries(params.options ?? {})) {
        if (v.trim()) qs.set(k, v.trim())
      }
      const path = `/api/panes/${encodeURIComponent(id)}/terminal`
      if (prefix.startsWith('http://') || prefix.startsWith('https://')) {
        const url = new URL(`${prefix}${path}`)
        url.search = qs.toString()
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
        return url.toString()
      }
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      return `${protocol}//${window.location.host}${prefix}${path}?${qs.toString()}`
    },
  }
}
