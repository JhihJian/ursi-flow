import { useEffect, useMemo, useState } from 'react'
import { region } from '@demand/react'
import { parse } from '@ursi/location'
import { isValidDevice } from '@ursi/location/listing'
import { ContextMenu, Dialog, type MenuItem, type MenuState } from '@ursi/sidebar'
import type { DeviceImportResult, DeviceInfo, DevicePingResult, SshConfigHost } from './api.ts'
import { useTreeStore } from './tree-store.ts'

/**
 * 设备管理对话框：设备清单是 fs-web 自己的事实（位置契约里 `ssh://<设备名>` 的那一段）。
 *
 * 三个标签页分别承担一件事：看现有连接（自检/编辑/删除）、新建或修改一条连接、
 * 从本机 ssh config 批量导入。保存前先自检连接，失败只提示，由用户决定是否仍然保存。
 */

const NAME_RULE = '设备名须匹配 [A-Za-z0-9][A-Za-z0-9._-]*'

type TabId = 'list' | 'form' | 'import'

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'list', label: '连接' },
  { id: 'form', label: '新建连接' },
  { id: 'import', label: '从 ssh config 导入' },
]

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** root 属于哪台设备：本机为 null。解析不了的位置按本机处理，不让分组把列表搞崩。 */
export function deviceOfRoot(root: string): string | null {
  try {
    return parse(root).device
  } catch {
    return null
  }
}

/** ssh 命令的本地校验：与服务端同一口径，先在前端说清楚，不白跑一次请求。 */
function commandProblem(command: string): string | null {
  if (command.split(/\s+/)[0] !== 'ssh') return '命令需要以 ssh 开头，例如 ssh -p 2222 user@host'
  if (/["'\\]/.test(command)) return '命令含引号或反斜杠，请改用 ~/.ssh/config 别名'
  return null
}

/**
 * ssh config 的 Host 别名转设备名：非法字符换成 `-`，并保证首字符是字母数字
 * （设备名规则首字符不允许 `.`、`_`、`-`，这类别名前面补一个 `h`）。
 */
function sanitizeName(host: string): string {
  const cleaned = host.trim().replace(/[^A-Za-z0-9._-]/g, '-')
  if (cleaned === '') return ''
  return /^[A-Za-z0-9]/.test(cleaned) ? cleaned : `h${cleaned}`
}

interface Notice {
  text: string
  error?: boolean
}

export interface DevicesDialogProps {
  open: boolean
  onClose: () => void
}

export function DevicesDialog({ open, onClose }: DevicesDialogProps) {
  const api = useTreeStore((state) => state.api)
  const workspaces = useTreeStore((state) => state.workspaces)
  const [tab, setTab] = useState<TabId>('list')
  const [devices, setDevices] = useState<DeviceInfo[] | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [editing, setEditing] = useState<{ name: string; command: string } | null>(null)
  const [version, setVersion] = useState(0)
  const [testing, setTesting] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<{ name: string; ok: boolean; text: string } | null>(null)
  const [agentByDevice, setAgentByDevice] = useState<Record<string, DevicePingResult>>({})
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [anchor, setAnchor] = useState<HTMLDivElement | null>(null)

  /** 每台设备下已登记的目录数：改名与删除都要提醒这些目录会失联。 */
  const dirCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const workspace of workspaces) {
      const device = deviceOfRoot(workspace.root)
      if (device === null) continue
      counts.set(device, (counts.get(device) ?? 0) + 1)
    }
    return counts
  }, [workspaces])
  const dirCountOf = (device: string): number => dirCounts.get(device) ?? 0

  useEffect(() => {
    let cancelled = false
    api
      .devices()
      .then((list) => {
        if (cancelled) return
        setDevices(list)
        setNotice(null)
      })
      .catch((error) => {
        if (!cancelled) setNotice({ text: messageOf(error), error: true })
      })
    return () => {
      cancelled = true
    }
  }, [api, version])

  /** 设备变更后重新拉清单，并让目录列表重新判定就绪状态（目录挂在设备下）。 */
  const afterChange = (next: Notice | null): void => {
    setNotice(next)
    setVersion((current) => current + 1)
    setTestResult(null)
    setAgentByDevice({})
    void useTreeStore.getState().loadWorkspaces()
  }

  const runTest = async (device: DeviceInfo): Promise<void> => {
    setTesting(device.name)
    setTestResult(null)
    try {
      const ping = await api.devicesPing(device.name)
      setAgentByDevice((current) => ({ ...current, [device.name]: ping }))
      setTestResult({
        name: device.name,
        ok: ping.ok,
        text: `连接正常 · ursi-agent ${ping.version}（${ping.os}/${ping.arch} · ${ping.rttMs}ms · ${ping.git ? 'git 可用' : '无 git'}）`,
      })
    } catch (error) {
      setTestResult({ name: device.name, ok: false, text: messageOf(error) })
    } finally {
      setTesting(null)
    }
  }

  const remove = async (name: string): Promise<void> => {
    try {
      await api.devicesRemove(name)
      if (editing?.name === name) setEditing(null)
      afterChange({ text: `已删除 ${name}` })
    } catch (error) {
      setNotice({ text: messageOf(error), error: true })
    }
  }

  /** 删除确认：与右键菜单同款的 heading 二次确认，标题里点明后果，不用输入设备名。 */
  const askRemove = (device: DeviceInfo, event: React.MouseEvent<HTMLButtonElement>): void => {
    if (!anchor) return
    const rect = event.currentTarget.getBoundingClientRect()
    const container = anchor.getBoundingClientRect()
    const items: MenuItem[] = [
      { label: '删除', danger: true, onSelect: () => void remove(device.name) },
      { label: '取消', onSelect: () => {} },
    ]
    setMenu({
      x: rect.left - container.left,
      y: rect.bottom - container.top + 4,
      heading: `删除 ${device.name}？其下 ${dirCountOf(device.name)} 个目录将未就绪，已开终端会关闭`,
      items,
    })
  }

  const list = (
    <div className="wsx-device-panel">
      {devices === null ? (
        <p className="wsx-device-note">读取中…</p>
      ) : devices.length === 0 ? (
        <p className="wsx-device-note">还没有登记设备。可以新建一条连接，或从本机 ssh config 导入。</p>
      ) : (
        <>
          <p className="wsx-device-note">
            共 {devices.length} 台。目录用 <code>ssh://设备名/路径</code> 指到这些机器上。
          </p>
          <ul className="wsx-device-list">
            {devices.map((device) => (
              <li key={device.name} className="wsx-device-row">
                <div className="wsx-device-main">
                  <span className="wsx-device-name">{device.name}</span>
                  {agentByDevice[device.name] ? (
                    <span
                      className="wsx-device-agent"
                      title={`${agentByDevice[device.name].os}/${agentByDevice[device.name].arch} · ${agentByDevice[device.name].rttMs}ms`}
                    >
                      agent {agentByDevice[device.name].version}
                    </span>
                  ) : null}
                  <span className="wsx-device-command" title={device.command}>
                    {device.command}
                  </span>
                  <span className="wsx-device-actions">
                    <button
                      type="button"
                      className="wsx-device-btn"
                      disabled={testing === device.name}
                      onClick={() => void runTest(device)}
                    >
                      {testing === device.name ? '自检中…' : '自检'}
                    </button>
                    <button
                      type="button"
                      className="wsx-device-btn"
                      onClick={() => {
                        setEditing({ name: device.name, command: device.command })
                        setTab('form')
                      }}
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="wsx-device-btn wsx-device-btn--danger"
                      onClick={(event) => askRemove(device, event)}
                    >
                      删除
                    </button>
                  </span>
                </div>
                {testResult?.name === device.name ? (
                  <p className={'wsx-device-note' + (testResult.ok ? '' : ' wsx-device-note--error')}>
                    {testResult.text}
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )

  return (
    <Dialog open={open} title="设备" onClose={onClose} width={560}>
      <div {...region('devices')}>
      {/* 菜单容器：右键菜单同款的浮层要挂在一个不滚动的相对定位盒子里。 */}
      <div className="wsx-dialog-anchor" ref={setAnchor}>
        <div className="wsx-dialog-tabs" role="tablist">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={'wsx-dialog-tab' + (tab === item.id ? ' wsx-dialog-tab--active' : '')}
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
        {notice ? (
          <p className={'wsx-device-note' + (notice.error ? ' wsx-device-note--error' : '')}>{notice.text}</p>
        ) : null}
        {tab === 'list' ? list : null}
        {tab === 'form' ? (
          <DeviceForm
            key={editing?.name ?? 'new'}
            editing={editing}
            dirCountOf={dirCountOf}
            onSaved={(text) => {
              setEditing(null)
              setTab('list')
              afterChange({ text })
            }}
            onCancelEdit={() => {
              setEditing(null)
              setTab('list')
            }}
          />
        ) : null}
        {tab === 'import' ? (
          <ImportPanel onChanged={(text) => afterChange({ text })} />
        ) : null}
        <ContextMenu state={menu} onClose={() => setMenu(null)} container={anchor} />
      </div>
      </div>
    </Dialog>
  )
}

interface DeviceFormProps {
  /** 编辑的设备；null 表示新建。 */
  editing: { name: string; command: string } | null
  dirCountOf: (device: string) => number
  onSaved: (notice: string) => void
  onCancelEdit: () => void
}

/** 新建 / 编辑表单：本地先校验，保存前自检，自检失败仍可「仍然保存」。 */
function DeviceForm({ editing, dirCountOf, onSaved, onCancelEdit }: DeviceFormProps) {
  const api = useTreeStore((state) => state.api)
  const [name, setName] = useState(editing?.name ?? '')
  const [command, setCommand] = useState(editing?.command ?? '')
  const [verifyError, setVerifyError] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const trimmedName = name.trim()
  const trimmedCommand = command.trim()
  const nameError = trimmedName !== '' && !isValidDevice(trimmedName) ? NAME_RULE : null
  const commandError = trimmedCommand !== '' ? commandProblem(trimmedCommand) : null
  const valid = trimmedName !== '' && trimmedCommand !== '' && nameError === null && commandError === null
  const renaming = editing !== null && trimmedName !== editing.name
  const affectedDirs = editing !== null && renaming ? dirCountOf(editing.name) : 0

  const submit = async (force = false): Promise<void> => {
    if (!valid || busy) return
    const commandChanged = editing === null || trimmedCommand !== editing.command
    if (editing !== null && !renaming && !commandChanged) {
      setError('没有需要保存的改动')
      return
    }
    setBusy(true)
    setError(null)
    try {
      // 命令变了才自检：只改名字的场景不该再等一轮 ssh。
      if (!force && commandChanged) {
        const result = await api.devicesTest(trimmedCommand)
        if (!result.ok) {
          setVerifyError(result.detail ?? '连接失败')
          return
        }
      }
      setVerifyError(null)
      if (editing === null) {
        await api.devicesCreate(trimmedName, trimmedCommand)
      } else {
        await api.devicesUpdate(editing.name, {
          newName: renaming ? trimmedName : undefined,
          command: commandChanged ? trimmedCommand : undefined,
        })
      }
      onSaved(editing === null ? `已添加 ${trimmedName}` : `已保存 ${trimmedName}`)
    } catch (submitError) {
      setError(messageOf(submitError))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="wsx-device-form">
      {editing ? (
        <p className="wsx-device-note">
          编辑「{editing.name}」。只改名字时不会重测连接；改名后该设备的目录要用新名字访问。
        </p>
      ) : null}
      <label className="wsx-device-field">
        <span className="wsx-device-field-label">设备名</span>
        <input
          className="wsx-device-input"
          value={name}
          autoFocus
          placeholder="nm105"
          aria-invalid={nameError ? true : undefined}
          onChange={(event) => {
            setName(event.target.value)
            setError(null)
          }}
        />
        {nameError ? <span className="wsx-device-hint wsx-device-hint--error">{nameError}</span> : null}
      </label>
      <label className="wsx-device-field">
        <span className="wsx-device-field-label">ssh 命令（完整命令，支持 config 别名、-p、-i、-J 等）</span>
        <input
          className="wsx-device-input"
          value={command}
          placeholder="ssh -p 10000 root@nm105"
          aria-invalid={commandError ? true : undefined}
          onChange={(event) => {
            setCommand(event.target.value)
            setVerifyError(null)
            setError(null)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            void submit()
          }}
        />
        {commandError ? <span className="wsx-device-hint wsx-device-hint--error">{commandError}</span> : null}
      </label>
      {affectedDirs > 0 ? (
        <p className="wsx-device-warn">
          改名后该设备下 {affectedDirs} 个已登记目录将失联，需要在目录清单里重新指向新名字。
        </p>
      ) : null}
      {verifyError ? (
        <div className="wsx-device-verify">
          <span className="wsx-device-note wsx-device-note--error">{verifyError}</span>
          <button type="button" className="wsx-device-btn" disabled={busy} onClick={() => void submit(true)}>
            仍然保存
          </button>
        </div>
      ) : null}
      {error ? <p className="wsx-device-note wsx-device-note--error">{error}</p> : null}
      <div className="wsx-device-foot">
        {editing ? (
          <button type="button" className="wsx-device-btn" disabled={busy} onClick={onCancelEdit}>
            取消编辑
          </button>
        ) : null}
        <span className="wsx-device-spacer" />
        <button type="button" className="wsx-device-btn wsx-device-btn--primary" disabled={!valid || busy} onClick={() => void submit()}>
          {busy ? '保存中…' : '保存'}
        </button>
      </div>
    </div>
  )
}

interface Draft {
  checked: boolean
  name: string
  command: string
}

/** 单台发现的主机转默认草稿：名称按设备名规则清洗，非默认端口显式带 -p。 */
function draftOf(host: SshConfigHost): Draft {
  const port = host.port ? ` -p ${host.port}` : ''
  return { checked: false, name: sanitizeName(host.host), command: `ssh${port} ${host.host}` }
}

function summaryOf(result: DeviceImportResult): string {
  const failed =
    result.failed.length > 0
      ? `；失败 ${result.failed.length} 条：${result.failed
          .map((item) => `${item.name}（${item.reason}）`)
          .join('；')}`
      : ''
  return `导入 ${result.imported.length} 条${failed}`
}

/** 从本机 ssh config 批量导入：服务端发现主机，这里勾选、改名，提交后展示逐条结果。 */
function ImportPanel({ onChanged }: { onChanged: (notice: string) => void }) {
  const api = useTreeStore((state) => state.api)
  const [hosts, setHosts] = useState<SshConfigHost[] | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [result, setResult] = useState<DeviceImportResult | null>(null)
  const [importing, setImporting] = useState(false)

  useEffect(() => {
    let cancelled = false
    api
      .sshConfigHosts()
      .then((list) => {
        if (cancelled) return
        setHosts(list)
        setDrafts(list.map(draftOf))
      })
      .catch((error) => {
        if (!cancelled) setLoadError(messageOf(error))
      })
    return () => {
      cancelled = true
    }
  }, [api])

  const selected = drafts.filter((draft) => draft.checked).length
  const allSelected = drafts.length > 0 && selected === drafts.length

  const patch = (index: number, changes: Partial<Draft>): void => {
    setDrafts((previous) =>
      previous.map((draft, position) => (position === index ? { ...draft, ...changes } : draft)),
    )
  }

  const toggleAll = (): void => {
    const next = !allSelected
    setDrafts((previous) => previous.map((draft) => ({ ...draft, checked: next })))
  }

  const submit = async (): Promise<void> => {
    if (selected === 0 || importing) return
    setImporting(true)
    try {
      const inputs = drafts.filter((draft) => draft.checked).map((draft) => ({
        name: draft.name.trim(),
        command: draft.command.trim(),
      }))
      const response = await api.devicesImport(inputs)
      setResult(response)
      // 导入成功的行移出列表，剩下的留在框里便于改错重试。
      const imported = new Set(response.imported.map((item) => item.name))
      setDrafts((previous) => previous.filter((draft) => !(draft.checked && imported.has(draft.name.trim()))))
      onChanged(summaryOf(response))
    } catch (error) {
      setLoadError(messageOf(error))
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="wsx-device-form">
      {loadError ? (
        <p className="wsx-device-note wsx-device-note--error">{loadError}</p>
      ) : hosts === null ? (
        <p className="wsx-device-note">正在读取 ssh config…</p>
      ) : drafts.length === 0 ? (
        <p className="wsx-device-note">
          {result ? summaryOf(result) : 'ssh config 里没有可导入的具体主机（没有 Host 别名）。'}
        </p>
      ) : (
        <>
          <div className="wsx-device-import-toolbar">
            <label className="wsx-device-check">
              <input type="checkbox" checked={allSelected} onChange={toggleAll} />
              全选（{drafts.length}）
            </label>
            <button
              type="button"
              className="wsx-device-btn wsx-device-btn--primary"
              disabled={selected === 0 || importing}
              onClick={() => void submit()}
            >
              {importing ? '导入中…' : `导入 ${selected}`}
            </button>
          </div>
          <ul className="wsx-device-list">
            {drafts.map((draft, index) => (
              <li key={`${draft.name}-${index}`} className="wsx-device-row wsx-device-row--inline">
                <label className="wsx-device-check">
                  <input
                    type="checkbox"
                    checked={draft.checked}
                    onChange={(event) => patch(index, { checked: event.target.checked })}
                  />
                </label>
                <input
                  className="wsx-device-input wsx-device-import-name"
                  value={draft.name}
                  aria-label="设备名"
                  onChange={(event) => patch(index, { name: event.target.value })}
                />
                <input
                  className="wsx-device-input wsx-device-import-command"
                  value={draft.command}
                  aria-label="ssh 命令"
                  onChange={(event) => patch(index, { command: event.target.value })}
                />
              </li>
            ))}
          </ul>
        </>
      )}
      {result !== null && drafts.length > 0 ? <p className="wsx-device-note">{summaryOf(result)}</p> : null}
    </div>
  )
}
