import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import type { ListDirFn } from '@ursi/directory-picker'
import { parse } from '@ursi/location'
import type { ProjectInput } from '@/api/types'
import { TodoHostProvider } from '@/module'
import { useTodoStore } from '@/store/todo-store'
import { ProjectEditorSheet } from './ProjectEditorSheet'

vi.mock('@/api/client', () => ({
  listProjects: vi.fn(),
  createProject: vi.fn(),
  updateProject: vi.fn(),
  deleteProject: vi.fn(),
  listTasks: vi.fn(),
  createTask: vi.fn(),
  updateTask: vi.fn(),
  deleteTask: vi.fn(),
  listDailyCounts: vi.fn(),
  getStats: vi.fn(),
}))

afterEach(() => {
  cleanup()
})

function openEditor(path: string | null) {
  useTodoStore.setState({
    projects: [
      {
        id: 'p1',
        name: 'Alpha',
        created_at: '2026-03-01T09:00:00Z',
        description: null,
        path,
        task_count: { pending: 0, in_progress: 0, blocked: 0, done: 0, cancelled: 0 },
        total_time_minutes: 0,
      },
    ],
    selectedProjectId: 'p1',
    projectEditing: { id: 'p1' },
  })
}

function renderSheet(host: Parameters<typeof TodoHostProvider>[0]['host'] = {}) {
  const saveProject = vi.fn(async () => {})
  useTodoStore.setState({ saveProject })
  const view = render(
    <TodoHostProvider host={host}>
      <ProjectEditorSheet />
    </TodoHostProvider>,
  )
  const save = () => fireEvent.click(view.getByText('save'))
  return { ...view, save, saveProject }
}

/** 选目录器的路径输入框（组件内部固定这个 aria-label）。 */
function completerInput(view: { getByLabelText: (text: string) => HTMLElement }): HTMLInputElement {
  return view.getByLabelText('目录路径') as HTMLInputElement
}

/**
 * 一个假浏览：按目录给子项，回包的 location 是规范位置。
 * `~` 开头的简写要 home 才能解析，这里按 `/home/me` 展开，模拟服务端的行为。
 */
function fakeListDir(tree: Record<string, string[]>): ListDirFn {
  return async (target) => {
    const absolute = target === '~' || target.startsWith('~/')
      ? `file:///home/me${target.slice(1)}`
      : target
    const location = parse(absolute)
    return { location, parent: null, entries: (tree[target] ?? []).map((name) => ({ name })) }
  }
}

beforeEach(() => {
  useTodoStore.setState({ projectEditing: null })
})

describe('项目编辑面板', () => {
  it('host 未注入 listDir 时只留手输路径框，不渲染选目录器', () => {
    openEditor('/data/dev/x')
    const view = renderSheet({})
    expect(view.getByLabelText('Project path')).toBeTruthy()
    expect(view.container.querySelector('.dp-completer')).toBeNull()
  })

  it('注入 listDir 后内嵌选目录器，路径框初值是项目位置，并从该位置列目录', async () => {
    openEditor('ssh://nm105/')
    const listDir = vi.fn<ListDirFn>(fakeListDir({ 'ssh://nm105/': ['srv'] }))
    const view = renderSheet({ listDir })

    expect(view.queryByLabelText('Project path')).toBeNull()
    expect(completerInput(view).value).toBe('ssh://nm105/')
    await waitFor(() => expect(listDir).toHaveBeenCalledWith('ssh://nm105/'))
    expect(await view.findByText('srv')).toBeTruthy()
  })

  it('双击选中目录后把位置 URI 写回 path，保存时原样提交', async () => {
    openEditor('ssh://nm105/')
    const listDir = vi.fn<ListDirFn>(fakeListDir({ 'ssh://nm105/': ['srv'] }))
    const view = renderSheet({ listDir })

    const row = await view.findByText('srv')
    await act(async () => {
      fireEvent.click(row)
      fireEvent.doubleClick(row)
    })
    view.save()
    await waitFor(() =>
      expect(view.saveProject).toHaveBeenCalledWith('p1', {
        name: 'Alpha',
        description: null,
        path: 'ssh://nm105/srv',
      } satisfies ProjectInput),
    )
  })

  it('选中的本机简写借一次浏览换成规范 URI，保存不报错', async () => {
    openEditor(null)
    // 没有路径的项目从主目录起步：`~` 由服务端展开，组件给出的仍是简写。
    const listDir = vi.fn<ListDirFn>(fakeListDir({ '~': ['docs'] }))
    const view = renderSheet({ listDir })

    expect(completerInput(view).value).toBe('~')
    const row = await view.findByText('docs')
    await act(async () => {
      fireEvent.doubleClick(row)
    })
    view.save()
    await waitFor(() =>
      expect(view.saveProject).toHaveBeenCalledWith('p1', {
        name: 'Alpha',
        description: null,
        // `~/docs/` 自己解析不了，用浏览回包的 location 换成规范 URI。
        path: 'file:///home/me/docs',
      } satisfies ProjectInput),
    )
  })

  it('保存时裸路径规范化为 file URI，ssh URI 原样', () => {
    openEditor('/data/x/')
    const view = renderSheet()
    view.save()
    expect(view.saveProject).toHaveBeenCalledWith('p1', {
      name: 'Alpha',
      description: null,
      path: 'file:///data/x',
    } satisfies ProjectInput)
    cleanup()

    openEditor('ssh://nm105/srv')
    const remote = renderSheet()
    remote.save()
    expect(remote.saveProject).toHaveBeenCalledWith('p1', {
      name: 'Alpha',
      description: null,
      path: 'ssh://nm105/srv',
    } satisfies ProjectInput)
  })

  it('路径非法时就地显示错误，不保存也不 alert', () => {
    openEditor('relative/path')
    const alert = vi.spyOn(window, 'alert')
    const view = renderSheet()
    view.save()
    expect(view.saveProject).not.toHaveBeenCalled()
    expect(view.getByRole('alert').textContent).toContain('位置必须是绝对路径或 URI')
    expect(alert).not.toHaveBeenCalled()
  })
})
