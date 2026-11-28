import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'

/**
 * 工作区当前显示什么、新对话落在哪个目录。
 *
 * 两种会话页面：轨迹页只读看历史，对话页才装配运行时。点侧栏恒定进轨迹页：
 * 看历史是最高频的事，不该为看一眼就装配运行时。对话页的入口只有轨迹页的「续接」
 * 与「新对话」。对话页的 `id` 为空是空对话页（发首条消息才建会话）。
 *
 * 页面不持久化：刷新回到空对话页，上次的会话就在侧栏里，点一下就回来。
 * cwd 在换 home 时由组合根清空：别的 home 下的目录对这里没有意义。
 */

export type PiPage =
  | { kind: 'trajectory'; id: string }
  | { kind: 'chat'; id: string | null }
  | { kind: 'config' }

interface PiNavValue {
  page: PiPage
  /** 回到空对话页。 */
  toDraft: () => void
  /** 看历史：打开某条会话的轨迹页，不装配运行时。 */
  toTrajectory: (sessionId: string) => void
  /** 续接：打开某条会话的对话页，由 ChatProvider 装配运行时。被占用时惰性分叉：装配推迟到发首条消息。 */
  toChat: (sessionId: string) => void
  toConfig: () => void
  exitConfig: () => void
  /** 新对话的工作目录：侧栏点选的目录或会话；没选就是 null，发送禁用。 */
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
  // 同一页重复点选不动：动了会重连事件流、清轨迹。
  const toTrajectory = useCallback(
    (sessionId: string) =>
      setPage((current) =>
        current.kind === 'trajectory' && current.id === sessionId ? current : { kind: 'trajectory', id: sessionId },
      ),
    [],
  )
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
    () => ({ page, toDraft, toTrajectory, toChat, toConfig, exitConfig, cwd, setCwd }),
    [page, toDraft, toTrajectory, toChat, toConfig, exitConfig, cwd],
  )
  return <PiNavContext.Provider value={value}>{children}</PiNavContext.Provider>
}

export function usePiNav(): PiNavValue {
  const value = useContext(PiNavContext)
  if (!value) throw new Error('usePiNav 必须在 PiNavProvider 内使用')
  return value
}
