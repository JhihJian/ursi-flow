import { useEffect, useState } from 'react'
import { useTodoHost } from '@/module'
import { useTodoStore } from '@/store/todo-store'
import { ProjectEditorSheet } from './ProjectEditorSheet'
import { TaskDetailSheet } from './TaskDetailSheet'
import { TaskSection } from './TaskSection'
import { MenuContainerProvider } from './menu-container'

/** 工作区挂载期间（即 Todo 模块处于展开态），把当前选中项目的路径同步到文件栏。 */
function TodoFilesSync() {
  const host = useTodoHost()
  const selectedProjectId = useTodoStore((state) => state.selectedProjectId)
  const detailTask = useTodoStore((state) =>
    state.detail?.mode === 'view' ? state.detail.task : null,
  )
  const projects = useTodoStore((state) => state.projects)
  const project =
    (detailTask?.project_id ? projects.find((item) => item.id === detailTask.project_id) : undefined) ??
    (selectedProjectId ? projects.find((item) => item.id === selectedProjectId) : undefined)

  useEffect(() => {
    if (!host.syncFilesLocation) return
    if (project?.path) {
      host.syncFilesLocation({ uri: project.path, source: 'todo', label: project.name })
    } else if (project) {
      host.syncFilesLocation(null)
    }
  }, [host, project?.id, project?.name, project?.path])

  return null
}

/** todo 工作区：任务列表与两个贴底浮层，不含模块标题区。 */
export function TodoWorkspace() {
  // 右键菜单 portal 进工作区根（不滚动），列表与关系图共用。
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null)
  return (
    <div className="todo-workspace" ref={setMenuContainer}>
      <TodoFilesSync />
      <MenuContainerProvider value={menuContainer}>
        <TaskSection />
        <ProjectEditorSheet />
        <TaskDetailSheet />
      </MenuContainerProvider>
    </div>
  )
}
