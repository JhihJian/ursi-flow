import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from 'react'
import type { Selection } from './contracts'

export type CompanionMode = 'split' | 'focus'

interface WorkspaceContextValue {
  selection: Selection | null
  select: (selection: Selection | null) => void
  /** 右侧伴随工作区是否打开（与主选中 selection 正交，互不覆盖）。 */
  companionOpen: boolean
  setCompanionOpen: (open: boolean) => void
  /** 伴随工作区显示方式：与主工作区并排分屏，或隐藏主工作区独占视图。 */
  companionMode: CompanionMode
  setCompanionMode: (mode: CompanionMode) => void
}

const WorkspaceContext = createContext<WorkspaceContextValue | null>(null)

export function WorkspaceProvider({ children }: { children: ReactNode }) {
  const [selection, setSelection] = useState<Selection | null>(null)
  const [companionOpen, setCompanionOpenState] = useState(false)
  const [companionMode, setCompanionModeState] = useState<CompanionMode>('split')
  const select = useCallback((next: Selection | null) => setSelection(next), [])
  const setCompanionOpen = useCallback((open: boolean) => setCompanionOpenState(open), [])
  const setCompanionMode = useCallback((mode: CompanionMode) => setCompanionModeState(mode), [])
  const value = useMemo(
    () => ({ selection, select, companionOpen, setCompanionOpen, companionMode, setCompanionMode }),
    [selection, select, companionOpen, setCompanionOpen, companionMode, setCompanionMode],
  )
  return <WorkspaceContext.Provider value={value}>{children}</WorkspaceContext.Provider>
}

export function useWorkspace(): WorkspaceContextValue {
  const value = useContext(WorkspaceContext)
  if (!value) throw new Error('useWorkspace 必须在 WorkspaceShell 内使用')
  return value
}

/** 同一份选中，供模块在独立入口里做可选读取。 */
export function useOptionalWorkspace(): WorkspaceContextValue | null {
  return useContext(WorkspaceContext)
}
