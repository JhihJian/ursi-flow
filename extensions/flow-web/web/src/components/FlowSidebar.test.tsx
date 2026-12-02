import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { build, parse } from '@ursi/location'
import type { DirListing, ListDirFn } from '@ursi/directory-picker'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { FlowClient, FlowConfig } from '../api'
import { FlowSidebar } from './FlowSidebar'
import { FlowHostContext } from '../host'
import { FlowProvider } from '../store'

/**
 * flow home 的编辑区：输入框常在，选目录器只在组合根注入了 `host.listDir` 时出现，
 * 且就嵌在输入框下方；从选目录器选中后把位置 URI 交给保存接口。
 */

const config: FlowConfig = {
  flowHome: 'file:///home/me/.ursi/flow',
  stateDir: '/home/me/.ursi/flow-web',
  runsRoot: '/home/me/.ursi/flow-web/runs',
  executors: [{ id: 'fake', title: 'Fake 执行器', description: '' }],
  defaultExecutor: 'fake',
}

function fakeClient(overrides: Partial<FlowClient> = {}): FlowClient {
  return {
    getConfig: async () => config,
    setFlowHome: async (flowHome) => ({ ...config, flowHome }),
    listFlows: async () => ({ flowHome: config.flowHome, flows: [] }),
    getFlow: async () => {
      throw new Error('no flow')
    },
    listRuns: async () => [],
    startRun: async () => {
      throw new Error('no start')
    },
    getRun: async () => {
      throw new Error('no run')
    },
    confirm: async () => {
      throw new Error('no run')
    },
    resume: async () => {
      throw new Error('no run')
    },
    stopRun: async () => {
      throw new Error('no run')
    },
    ...overrides,
  }
}

const noop = () => undefined
const sidebarProps = { collapsed: false, collapse: noop, expand: noop }

/** 等选目录器的防抖窗口（200ms）过去，并让 React 把期间的状态更新刷掉。 */
async function settle(ms = 320): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms))
  })
}

/** 写受控输入框的值：绕过 React 的 value 拦截，再补一次 input 事件。 */
function typeInto(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

function press(input: HTMLElement, key: string): void {
  input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

/** 按位置 URI 建清单：`location` 与 `parent` 交给位置契约推导，测试不自己拼路径。 */
function listingOf(target: string, names: string[]): DirListing {
  const location = parse(target, { home: '/home/me' })
  return { location, parent: build('file', '/'), entries: names.map((name) => ({ name })) }
}

describe('flow home 编辑区', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
  })

  async function render(client: FlowClient, host: { listDir?: ListDirFn } = {}): Promise<void> {
    await act(async () => {
      root.render(
        <FlowHostContext.Provider value={host}>
          <FlowProvider client={client}>
            <FlowSidebar {...sidebarProps} />
          </FlowProvider>
        </FlowHostContext.Provider>,
      )
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  function buttonOf(target: HTMLElement, label: string): HTMLButtonElement | undefined {
    return Array.from(target.querySelectorAll('button')).find(
      (button) => button.textContent === label,
    )
  }

  function pathInput(): HTMLInputElement | null {
    return container.querySelector<HTMLInputElement>('input[aria-label="目录路径"]')
  }

  function rowOf(name: string): HTMLElement {
    const row = Array.from(container.querySelectorAll<HTMLElement>('.dp-completer-row')).find(
      (candidate) => candidate.querySelector('.dp-completer-name')?.textContent === name,
    )
    if (row === undefined) throw new Error(`没有名为 ${name} 的候选行`)
    return row
  }

  it('显示当前位置 URI；点「修改」出现输入框，没注入 listDir 时不渲染选目录器', async () => {
    await render(fakeClient())
    expect(container.textContent).toContain('file:///home/me/.ursi/flow')

    await act(async () => {
      buttonOf(container, '修改')!.click()
    })
    const input = container.querySelector<HTMLInputElement>('input[aria-label="flow home 目录"]')
    expect(input?.value).toBe('file:///home/me/.ursi/flow')
    expect(input?.placeholder).toBe('路径，如 /data/flows')
    expect(pathInput()).toBeNull()
  })

  it('注入了 listDir 时在表单下方内嵌选目录器，选中目录后把位置 URI 交给保存接口并收起编辑区', async () => {
    const setFlowHome = vi.fn(async (flowHome: string) => ({ ...config, flowHome }))
    const listDir = vi.fn<ListDirFn>(async (target) => listingOf(target, ['flows', 'archive']))
    await render(fakeClient({ setFlowHome }), { listDir })

    await act(async () => {
      buttonOf(container, '修改')!.click()
    })
    const input = pathInput()
    expect(input?.value).toBe('file:///home/me/.ursi/flow')

    // 停在带尾斜杠的目录上：候选就是它的子目录，不受过滤影响。
    await act(async () => {
      typeInto(input!, 'file:///home/me/.ursi/flow/')
    })
    await settle()
    expect(listDir).toHaveBeenCalledWith('file:///home/me/.ursi/flow/')
    expect(container.textContent).toContain('flows')

    // 双击候选行直接选中该位置。
    await act(async () => {
      rowOf('flows').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    expect(setFlowHome).toHaveBeenCalledWith('file:///home/me/.ursi/flow/flows/')
    expect(pathInput()).toBeNull()
    expect(container.textContent).toContain('file:///home/me/.ursi/flow/flows/')
  })

  it('选目录器里按 Esc 与输入框旁的取消同一语义：收起整个编辑区', async () => {
    const listDir = vi.fn<ListDirFn>(async (target) => listingOf(target, []))
    await render(fakeClient(), { listDir })
    await act(async () => {
      buttonOf(container, '修改')!.click()
    })
    const input = pathInput()!
    await settle()

    // 第一下只清掉输入里的过滤文字（`flow`），第二下才取消。
    await act(async () => {
      press(input, 'Escape')
    })
    expect(pathInput()?.value).toBe('file:///home/me/.ursi/')
    await act(async () => {
      press(input, 'Escape')
    })

    expect(pathInput()).toBeNull()
    expect(container.querySelector('input[aria-label="flow home 目录"]')).toBeNull()
    expect(buttonOf(container, '修改')).toBeDefined()
    expect(container.textContent).toContain('file:///home/me/.ursi/flow')
  })
})
