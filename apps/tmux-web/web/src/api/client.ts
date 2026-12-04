import type { Device, HostMetrics, TmuxSessionsResponse, TmuxWindowsResponse } from './types'

export interface TmuxApiOptions {
  /** API 前缀。缺省 `/api`（独立入口的同源代理）；嵌入工作区时由宿主注入 `/api/tmux-web`。 */
  baseUrl?: string
}

export class ApiError extends Error {
  readonly status: number
  /** 服务端错误码：`bad_request`、`device_not_found`、`ssh_error`、`fs_unavailable`、`metrics_unsupported`、`internal`。 */
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'ApiError'
    this.status = status
    this.code = code
  }
}

/**
 * 一条 API/WS 通道：HTTP 走 baseUrl 前缀，终端 WS 地址由同一前缀推导。
 * 所有按设备寻址的路径都把设备名做 percent-encoding：设备名是路径参数，不是裸文本。
 */
export class TmuxApi {
  readonly baseUrl: string

  constructor(options: TmuxApiOptions = {}) {
    this.baseUrl = options.baseUrl ?? '/api'
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      ...init,
      headers: { 'Content-Type': 'application/json', ...init?.headers },
    })
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as {
        error?: string
        code?: string
      } | null
      throw new ApiError(
        body?.error ?? `API error: ${response.status}`,
        response.status,
        body?.code ?? 'internal',
      )
    }
    return (await response.json()) as T
  }

  health(): Promise<string> {
    return fetch(`${this.baseUrl}/health`).then((response) => response.text())
  }

  /** 设备清单：本模块不持有连接数据，清单由 fs-web 提供，这里只是转发。 */
  listDevices(): Promise<{ devices: Device[] }> {
    return this.request('/devices')
  }

  /** 列出远端 tmux 会话；sessions 为 null 表示远端没有 tmux。 */
  listTmuxSessions(device: string): Promise<TmuxSessionsResponse> {
    return this.request(`/devices/${encodeURIComponent(device)}/tmux-sessions`)
  }

  /** 移除远端 tmux 会话（kill-session，其中进程一并结束）。 */
  killTmuxSession(device: string, session: string): Promise<{ success: boolean }> {
    return this.request(
      `/devices/${encodeURIComponent(device)}/tmux-sessions/${encodeURIComponent(session)}`,
      { method: 'DELETE' },
    )
  }

  /** 列出 tmux 会话内的 window；windows 为 null 表示远端没有 tmux。 */
  listTmuxWindows(device: string, session: string): Promise<TmuxWindowsResponse> {
    return this.request(
      `/devices/${encodeURIComponent(device)}/tmux-sessions/${encodeURIComponent(session)}/windows`,
    )
  }

  /** 新建 tmux window；name 可空，tmux 默认以当前程序命名。 */
  createTmuxWindow(device: string, session: string, name = ''): Promise<{ success: boolean }> {
    return this.request(
      `/devices/${encodeURIComponent(device)}/tmux-sessions/${encodeURIComponent(session)}/windows`,
      { method: 'POST', body: JSON.stringify({ name }) },
    )
  }

  /** 切换会话的当前 window（作用于远端 tmux server，attach 中的终端立即换画面）。 */
  selectTmuxWindow(device: string, session: string, index: number): Promise<{ success: boolean }> {
    return this.request(
      `/devices/${encodeURIComponent(device)}/tmux-sessions/${encodeURIComponent(session)}/windows/${index}/select`,
      { method: 'POST' },
    )
  }

  /** 关闭 tmux window（kill-window，其中窗格进程一并结束）。 */
  killTmuxWindow(device: string, session: string, index: number): Promise<{ success: boolean }> {
    return this.request(
      `/devices/${encodeURIComponent(device)}/tmux-sessions/${encodeURIComponent(session)}/windows/${index}`,
      { method: 'DELETE' },
    )
  }

  /** 采样远端设备资源。每次请求由服务端跑一轮独立的批量 ssh。 */
  getMetrics(device: string): Promise<HostMetrics> {
    return this.request(`/devices/${encodeURIComponent(device)}/metrics`)
  }

  /**
   * 终端 WS 地址：tmuxSession 缺省为 ssh-main，cols/rows 为面板初始尺寸，
   * cwd 为远端初始目录（设备内绝对路径，仅在标签带 cwd 时发送）。
   */
  terminalWsUrl(
    device: string,
    tmuxSession: string | undefined,
    cols: number,
    rows: number,
    cwd?: string,
  ): string {
    const params = new URLSearchParams()
    if (tmuxSession) params.set('tmux_session', tmuxSession)
    // 与 tmux_session 同一条编码链：URLSearchParams 负责 percent-encoding，中文、空格都能过。
    if (cwd) params.set('cwd', cwd)
    params.set('cols', String(cols))
    params.set('rows', String(rows))
    const query = params.toString()
    const path = `/devices/${encodeURIComponent(device)}/terminal`
    const base = this.baseUrl
    if (base.startsWith('http://') || base.startsWith('https://')) {
      const url = new URL(`${base.replace(/\/+$/, '')}${path}`)
      url.search = query
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      return url.toString()
    }
    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws'
    return `${protocol}://${window.location.host}${base}${path}?${query}`
  }
}
