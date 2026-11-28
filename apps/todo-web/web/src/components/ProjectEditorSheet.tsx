import { useCallback, useEffect, useState } from 'react'
import { DirCompleter } from '@ursi/directory-picker'
import type { DeviceOption, ListDirFn } from '@ursi/directory-picker'
import { parse } from '@ursi/location'
import { region } from '@demand/react'
import type { ProjectStats } from '@/api/types'
import { errorMessage } from '@/lib/ui'
import { useTodoHost } from '@/module'
import { useTodoStore } from '@/store/todo-store'

interface ProjectFormProps {
  id: string | null
  project?: ProjectStats
}

/**
 * 选中的位置写回 path。选目录器进入目录后给的是服务端规范化过的 URI；
 * 用户直接在输入框里敲 `~/x` 或裸路径点「用这个目录」时还是简写，借一次浏览换回规范位置。
 */
async function toUri(picked: string, listDir: ListDirFn): Promise<string> {
  try {
    return parse(picked).uri
  } catch {
    return (await listDir(picked)).location.uri
  }
}

function ProjectForm({ id, project }: ProjectFormProps) {
  const saveProject = useTodoStore((state) => state.saveProject)
  const cancelProjectForm = useTodoStore((state) => state.cancelProjectForm)
  const host = useTodoHost()

  const [name, setName] = useState(project?.name ?? '')
  const [description, setDescription] = useState(project?.description ?? '')
  // 路径存的是位置 URI（或旧数据里的裸路径简写），保存时统一规范化。
  const [path, setPath] = useState(project?.path ?? '')
  const [formError, setFormError] = useState<string | null>(null)

  // 设备清单由组合根注入（fs-web 的 commands.listDevices）；独立运行或宿主未接时为空，选目录器只有本机。
  const listDevices = host.devices
  const deviceCommandOf = host.deviceCommandOf
  const [devices, setDevices] = useState<DeviceOption[]>([])
  // 设备 → ssh 命令的同步表：host 给的可能是一个 Promise，拉平后传给选目录器做检索匹配。
  const [commands, setCommands] = useState<Record<string, string>>({})
  useEffect(() => {
    if (!listDevices) return
    let cancelled = false
    listDevices()
      .then(async (list) => {
        if (cancelled) return
        setDevices(list.map((item) => ({ device: item.device, label: item.label })))
        if (!deviceCommandOf) return
        const entries = await Promise.all(
          list.map(async (item) => [item.device, await deviceCommandOf(item.device)] as const),
        )
        if (!cancelled) {
          setCommands(Object.fromEntries(entries.filter((pair): pair is readonly [string, string] => typeof pair[1] === 'string')))
        }
      })
      .catch(() => {
        if (!cancelled) setDevices([])
      })
    return () => {
      cancelled = true
    }
  }, [listDevices, deviceCommandOf])
  const commandOf = useCallback((device: string) => commands[device], [commands])

  /** 选中一个位置就写回 path，面板不关：名称与描述改完再点保存。 */
  const pickPath = (picked: string) => {
    const listDir = host.listDir
    if (!listDir) return
    void toUri(picked, listDir).then(
      (uri) => {
        setFormError(null)
        setPath(uri)
      },
      (error) => setFormError(errorMessage(error)),
    )
  }

  const save = () => {
    const trimmed = name.trim()
    if (!trimmed) {
      setFormError('Project name is required')
      return
    }
    // 目录是位置 URI：选目录器已给出规范位置，手输的裸路径按本机简写规范化成 file:///，ssh:// 原样保留。
    // 这里只做形态规范化，不展开 `~`、不探活，远程目录的处理交给接收方。
    const typedPath = path.trim()
    let normalizedPath: string | null = null
    if (typedPath) {
      try {
        normalizedPath = parse(typedPath).uri
      } catch (error) {
        setFormError(errorMessage(error))
        return
      }
    }
    setFormError(null)
    void saveProject(id, {
      name: trimmed,
      description: description.trim() || null,
      path: normalizedPath,
    }).catch((error) => setFormError(`Failed to save project: ${errorMessage(error)}`))
  }

  return (
    <section
      className="project-sheet"
      {...region('project-editor')}
      role="dialog"
      aria-modal="false"
      aria-label="Project form"
    >
      <div className="project-sheet-body">
        <input
          className="detail-title-input"
          type="text"
          placeholder="Project name"
          value={name}
          aria-label="Project name"
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
        <div className="project-sheet-fields">
          <label className="project-sheet-field">
            <span className="form-label">Description</span>
            <textarea
              className="form-textarea project-sheet-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>
          <div className="project-sheet-field project-sheet-path">
            <span className="form-label">Path</span>
            {/* 注入了浏览能力就用选目录器（自带路径输入与联想）；独立页面没有浏览路由，只留手输。 */}
            {host.listDir ? (
              <DirCompleter
                listDir={host.listDir}
                createDir={host.createDir}
                devices={devices}
                deviceCommandOf={commandOf}
                initial={project?.path ?? '~'}
                onPick={pickPath}
                submitLabel="用这个目录"
              />
            ) : (
              <input
                className="form-input"
                type="text"
                placeholder="路径或 ssh://设备/路径，如 /data/dev/x"
                value={path}
                aria-label="Project path"
                onChange={(event) => setPath(event.target.value)}
              />
            )}
          </div>
        </div>
        {formError ? (
          <p className="project-sheet-error" role="alert">
            {formError}
          </p>
        ) : null}
      </div>
      <footer className="detail-footer">
        <div className="detail-modes" />
        <div className="detail-actions">
          <button type="button" className="btn" onClick={cancelProjectForm}>
            cancel
          </button>
          <button type="button" className="btn btn-primary" onClick={save}>
            save
          </button>
        </div>
      </footer>
    </section>
  )
}

/** 项目的新建与编辑都在这块底部面板里完成。 */
export function ProjectEditorSheet() {
  const editing = useTodoStore((state) => state.projectEditing)
  const project = useTodoStore((state) =>
    state.projectEditing?.id
      ? state.projects.find((candidate) => candidate.id === state.projectEditing?.id)
      : undefined,
  )

  if (!editing) return null
  return <ProjectForm key={editing.id ?? 'new'} id={editing.id} project={project} />
}
