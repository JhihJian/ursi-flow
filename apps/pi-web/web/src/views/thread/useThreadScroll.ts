import { useCallback, useEffect, useRef } from 'react'

/**
 * 轨迹区的滚动跟随：进入一条会话先定位到最新消息，之后新内容到达时贴住底部，
 * 用户往上翻时就不打扰。
 *
 * 轨迹的真实滚动窗格在组件库内部：阅读/执行视图是 `.view-pane`，记录表是 `.record-list`；
 * 外层容器只在流式回执撑高时才滚。找不到内部窗格就退回外层容器。
 *
 * @param revision 内容变一次加一：进入时的「先到底」等它推进再跳。
 * @param contentKey 内容本身的引用（transcript、partial 等）：变了就尝试贴底。
 * @param ready 当前会话的内容是否已排出：没排出时不跳；回落后再置位，换会话后加载完同样先到底。
 */
export function useThreadScroll(revision: number, contentKey: unknown, ready: boolean) {
  const bodyRef = useRef<HTMLDivElement | null>(null)
  const wasNearBottomRef = useRef(true)
  const pendingJumpRef = useRef(true)

  const scrollPaneOf = useCallback((): HTMLElement | null => {
    const body = bodyRef.current
    if (!body) return null
    return body.querySelector<HTMLElement>('.view-pane, .record-list') ?? body
  }, [])

  /** 外层容器与内部窗格都推到底部：用户在哪个窗格上滚动都能落在最新消息。 */
  const scrollToBottom = useCallback(() => {
    const body = bodyRef.current
    const pane = scrollPaneOf()
    if (pane && pane !== body) pane.scrollTop = pane.scrollHeight
    if (body) body.scrollTop = body.scrollHeight
  }, [scrollPaneOf])

  /** 是否停在底部附近：外层与内部窗格任一在底部即算。 */
  const nearBottom = useCallback(() => {
    const body = bodyRef.current
    if (!body) return true
    const close = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight < 240
    const pane = scrollPaneOf()
    return pane !== null && close(pane)
  }, [scrollPaneOf])

  // ready 回落后重新置标记：切到另一条还没加载的会话，加载完同样要先到底。
  useEffect(() => {
    if (ready) pendingJumpRef.current = true
  }, [ready])

  useEffect(() => {
    if (!pendingJumpRef.current || !ready) return
    const frame = requestAnimationFrame(() => {
      pendingJumpRef.current = false
      scrollToBottom()
      // 阅读视图按内容测量布局，下一帧再校准一次。
      requestAnimationFrame(() => {
        if (!pendingJumpRef.current) scrollToBottom()
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [revision, ready, scrollToBottom])

  // 用户是否停在底部附近只在滚动时记录：新内容到达时此刻的判断才可靠。
  // 视图切换会换掉内部窗格，跟着 revision 重挂一次监听。
  useEffect(() => {
    const body = bodyRef.current
    if (!body) return
    const record = () => {
      wasNearBottomRef.current = nearBottom()
    }
    const pane = scrollPaneOf()
    body.addEventListener('scroll', record, { passive: true })
    pane?.addEventListener('scroll', record, { passive: true })
    return () => {
      body.removeEventListener('scroll', record)
      pane?.removeEventListener('scroll', record)
    }
  }, [nearBottom, scrollPaneOf, revision, contentKey])

  // 新内容到达时贴住底部；用户往上翻时不打扰。
  useEffect(() => {
    if (!wasNearBottomRef.current) return
    scrollToBottom()
  }, [revision, contentKey, scrollToBottom])

  return { bodyRef, scrollToBottom }
}
