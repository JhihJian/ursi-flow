import {
  DirCompleter,
  type CreateDirFn,
  type DeviceOption,
  type ListDirFn,
} from '@ursi/directory-picker'
import '@ursi/directory-picker/style.css'
import { Dialog } from '@ursi/sidebar'
import { SidebarFrame, type ModuleSidebarProps } from '@ursi/workspace-shell'
import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import { usePaneStore } from './store.tsx'

export interface PaneModuleHost {
  listDir?: ListDirFn
  createDir?: CreateDirFn
  devices?: () => Promise<DeviceOption[]>
  getSelectedLocation?: () => string | null
  openInFiles?: (target: { uri: string; filePath?: string; source?: string; label?: string }) => Promise<void>
}

export interface PaneSidebarProps extends Partial<ModuleSidebarProps> {
  host?: PaneModuleHost
  onActivate?: (id: string, label: string) => void
}

const REMOTE_DEVICE_PALETTE = [
  '#0ea5e9', // 天蓝
  '#8b5cf6', // 紫罗兰
  '#f59e0b', // 琥珀橙
  '#14b8a6', // 青绿
  '#ec4899', // 玫红
  '#6366f1', // 靛蓝
  '#ef4444', // 珊瑚红
]

const CONFIG_BRAND_COLORS: Record<string, string> = {
  agy: '#1a73e8',   // Google 品牌蓝
  pi: '#d6336c',    // Pi 树莓品红
  shell: '#16a34a', // 经典终端绿
}

function hashIndex(input: string, mod: number): number {
  let hash = 2166136261
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % mod
}

export function deviceToneStyle(locationUri: string): CSSProperties {
  if (!locationUri.startsWith('ssh://')) {
    return { '--pane-device-accent': '#475569' } as CSSProperties
  }
  const dev = locationUri.slice('ssh://'.length).split('/')[0] || 'remote'
  const color = REMOTE_DEVICE_PALETTE[hashIndex(dev, REMOTE_DEVICE_PALETTE.length)]
  return { '--pane-device-accent': color } as CSSProperties
}

export function configToneStyle(configId: string): CSSProperties {
  const key = configId.trim().toLowerCase()
  const color =
    CONFIG_BRAND_COLORS[key] ??
    REMOTE_DEVICE_PALETTE[hashIndex(key || 'shell', REMOTE_DEVICE_PALETTE.length)]
  return { '--pane-config-accent': color } as CSSProperties
}

export function deviceLabelOf(locationUri: string): string {
  if (locationUri.startsWith('ssh://')) {
    const dev = locationUri.slice('ssh://'.length).split('/')[0]
    return dev || '远程'
  }
  return '本机'
}

export function pathLabelOf(locationUri: string): string {
  if (locationUri.startsWith('ssh://')) {
    const rest = locationUri.slice('ssh://'.length)
    const idx = rest.indexOf('/')
    return idx >= 0 ? rest.slice(idx) : '/'
  }
  if (locationUri.startsWith('file://')) return locationUri.slice('file://'.length) || '/'
  return locationUri || '/'
}

export function PaneSidebar({
  collapsed = false,
  collapse = () => {},
  expand = () => {},
  host,
  onActivate,
}: PaneSidebarProps) {
  const { configs, panes, activeId, pendingLaunches, error, selectPane, openPane, closePane, refresh } = usePaneStore()
  const [newCwd, setNewCwd] = useState('')
  const [pickerOpen, setPickerOpen] = useState(false)
  const [devices, setDevices] = useState<DeviceOption[]>([])

  useEffect(() => {
    if (!pickerOpen || !host?.devices) return
    let cancelled = false
    host
      .devices()
      .then((list) => {
        if (!cancelled) setDevices(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [host, pickerOpen])

  const groups = useMemo(() => {
    const map = new Map<
      string,
      { label: string; device: string; path: string; locationUri: string; items: typeof panes }
    >()
    for (const p of panes) {
      let g = map.get(p.locationUri)
      if (!g) {
        g = {
          label: p.projectName || p.cwd,
          device: deviceLabelOf(p.locationUri),
          path: pathLabelOf(p.locationUri),
          locationUri: p.locationUri,
          items: [],
        }
        map.set(p.locationUri, g)
      }
      g.items.push(p)
    }
    return [...map.values()]
  }, [panes])

  const pendingOnly = useMemo(() => {
    const liveIds = new Set(panes.map((p) => p.id))
    return Object.values(pendingLaunches).filter((p) => !liveIds.has(p.id))
  }, [panes, pendingLaunches])

  const activePaneCwd = useMemo(() => {
    if (!activeId) return undefined
    const live = panes.find((p) => p.id === activeId)
    if (live?.locationUri) return live.locationUri
    const pending = pendingLaunches[activeId]
    return pending?.cwd || undefined
  }, [activeId, panes, pendingLaunches])

  const resolveLaunchCwd = () =>
    newCwd.trim() || host?.getSelectedLocation?.() || activePaneCwd || undefined

  const handleSelect = (id: string, label: string) => {
    selectPane(id)
    onActivate?.(id, label)
  }

  const handleCreate = (configId: string, label: string) => {
    const id = openPane({ configId, cwd: resolveLaunchCwd() })
    onActivate?.(id, label)
  }

  return (
    <SidebarFrame
      title="Pane 终端"
      collapsed={collapsed}
      collapse={collapse}
      expand={expand}
      items={[{ label: '活跃', value: String(panes.length) }]}
      actions={
        <button type="button" className="pane-btn-ghost" onClick={() => void refresh()} title="刷新列表">
          ↻
        </button>
      }
    >
      <div className="pane-sidebar">
        <div className="pane-launcher">
          <div className="pane-dir-row">
            <input
              className="pane-cwd-input"
              value={newCwd}
              onChange={(e) => setNewCwd(e.target.value)}
              placeholder="工作目录（file:// 或 ssh://）"
            />
            {host?.listDir && (
              <button
                type="button"
                className="pane-btn"
                title="选择本机或远程目录"
                onClick={() => setPickerOpen(true)}
              >
                目录…
              </button>
            )}
          </div>
          <div className="pane-config-buttons">
            {configs.map((cfg) => (
              <button
                key={cfg.id}
                type="button"
                className="pane-btn pane-config-btn"
                data-config={cfg.id}
                style={configToneStyle(cfg.id)}
                onClick={() => handleCreate(cfg.id, cfg.label)}
              >
                + {cfg.label}
              </button>
            ))}
          </div>
        </div>

        {error && <div className="pane-error">{error}</div>}

        <div className="pane-list">
          {pendingOnly.map((p) => (
            <div
              key={p.id}
              className={`pane-item ${activeId === p.id ? 'is-active' : ''}`}
              style={{ ...deviceToneStyle(p.cwd), ...configToneStyle(p.configId) }}
              onClick={() => handleSelect(p.id, `${p.configId} (${p.cwd})`)}
            >
              <span className="pane-dot is-idle" />
              <div className="pane-item-body">
                <div className="pane-item-title">启动中 ({p.configId})</div>
                <div className="pane-item-meta">
                  <span className="pane-badge" data-config={p.configId}>
                    {p.configId}
                  </span>
                  <span className="pane-device-badge">{deviceLabelOf(p.cwd)}</span>
                  <span className="pane-item-path">{pathLabelOf(p.cwd)}</span>
                </div>
              </div>
            </div>
          ))}

          {groups.map((group) => (
            <div
              key={group.locationUri}
              className="pane-group"
              style={deviceToneStyle(group.locationUri)}
            >
              <div className="pane-group-header" title={group.locationUri}>
                <span className="pane-device-badge">{group.device}</span>
                <span className="pane-group-name">{group.label}</span>
                <span className="pane-group-path">{group.path}</span>
              </div>
              {group.items.map((item) => (
                <div
                  key={item.id}
                  className={`pane-item ${activeId === item.id ? 'is-active' : ''}`}
                  style={configToneStyle(item.configId)}
                  onClick={() => handleSelect(item.id, `${item.title} (${item.cmd})`)}
                >
                  <span className={`pane-dot ${item.status === 'running' ? 'is-running' : 'is-idle'}`} />
                  <div className="pane-item-body">
                    <div className="pane-item-title" title={item.title}>
                      {item.title}
                    </div>
                    <div className="pane-item-meta">
                      <span className="pane-badge" data-config={item.configId}>
                        {item.configId}
                      </span>
                      <span>{item.cmd}</span>
                      <span className="pane-item-device">@{group.device}</span>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="pane-close-btn"
                    title="关闭终端"
                    onClick={(e) => {
                      e.stopPropagation()
                      void closePane(item.id)
                    }}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          ))}

          {groups.length === 0 && pendingOnly.length === 0 && (
            <div className="pane-empty">暂无运行中的受管终端，点击上方按钮新建。</div>
          )}
        </div>
      </div>

      {host?.listDir && (
        <Dialog open={pickerOpen} title="选择工作目录" width={540} onClose={() => setPickerOpen(false)}>
          <DirCompleter
            variant="dialog"
            listDir={host.listDir}
            createDir={host.createDir}
            devices={devices}
            initial={resolveLaunchCwd() || '/'}
            submitLabel="使用此目录"
            onPick={(uri) => {
              setNewCwd(uri)
              setPickerOpen(false)
            }}
            onCancel={() => setPickerOpen(false)}
          />
        </Dialog>
      )}
    </SidebarFrame>
  )
}
