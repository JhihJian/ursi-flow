import {
  createContext,
  useContext,
  useEffect,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import type { DrawController, DrawState } from './store.ts'

const DrawContext = createContext<DrawController | null>(null)

/** 模块的上下文根：只放 controller，不渲染 DOM（外壳契约第 5 节）。 */
export function DrawProvider({
  controller,
  children,
}: {
  controller: DrawController
  children: ReactNode
}) {
  useEffect(() => {
    void controller.refresh()
  }, [controller])
  return <DrawContext.Provider value={controller}>{children}</DrawContext.Provider>
}

/** 侧边栏与工作区共用同一份快照；状态只有一个来源，别处不再复制。 */
export function useDraw(): DrawState & { controller: DrawController } {
  const controller = useContext(DrawContext)
  if (!controller) throw new Error('useDraw 必须在 DrawProvider 内使用')
  const state = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  )
  return { ...state, controller }
}
