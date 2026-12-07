import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

/**
 * 工作区当前显示什么、新对话落在哪个目录。
 *
 * 两种页面：对话页（chat）与配置页（config）。对话页 `id` 为空是空对话页
 * （发首条消息才建会话）；点侧栏会话行直接进入对话页。
 *
 * 页面不持久化：刷新回到空对话页。cwd 在换 home 时由组合根清空。
 */

export type PiPage =
  | { kind: 'chat'; id: string | null }
  | { kind: 'config' }

interface PiNavValue {
  page: PiPage
  /** 回到空对话页。 */
  toDraft: () => void
  /** 打开某条会话的对话页，由 ChatProvider 装配运行时。被占用时惰性分叉。 */
  toChat: (sessionId: string) => void
  toConfig: () => void
  exitConfig: () => void
  /** 新对话的工作目录：来自目录选择器或侧栏点选；未选时可回落到 home 默认目录。 */
  cwd: string | null
  setCwd: (cwd: string | null) => void
}

const PiNavContext = createContext<PiNavValue | null>(null)

const DRAFT: PiPage = { kind: 'chat', id: null }

export function PiNavProvider({ children }: { children: ReactNode }) {
  const [page, setPage] = useState<PiPage>(DRAFT)
  const [previous, setPrevious] = useState<PiPage>(DRAFT)
  const [cwd, setCwd] = useState<string | null>(null)

  const toDraft = useCallback(() => setPage(DRAFT), [])
  const toChat = useCallback(
    (sessionId: string) =>
      setPage((current) =>
        current.kind === 'chat' && current.id === sessionId ? current : { kind: 'chat', id: sessionId },
      ),
    [],
  )
  const toConfig = useCallback(
    () =>
      setPage((current) => {
        if (current.kind === 'config') return current
        setPrevious(current)
        return { kind: 'config' }
      }),
    [],
  )
  const exitConfig = useCallback(() => setPage(previous), [previous])

  const value = useMemo<PiNavValue>(
    () => ({ page, toDraft, toChat, toConfig, exitConfig, cwd, setCwd }),
    [page, toDraft, toChat, toConfig, exitConfig, cwd],
  )
  return <PiNavContext.Provider value={value}>{children}</PiNavContext.Provider>
}

export function usePiNav(): PiNavValue {
  const value = useContext(PiNavContext)
  if (!value) throw new Error('usePiNav 必须在 PiNavProvider 内使用')
  return value
}
