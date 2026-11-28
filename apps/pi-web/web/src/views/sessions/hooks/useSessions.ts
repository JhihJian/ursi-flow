import { useCallback, useEffect, useRef, useState } from 'react'
import type { Listing, SessionsApi } from '../api'
import { parseCollectionFrame } from '../api'
import { applyFrame, type Collection } from '../collection'

/** 明细还在后台读时最多自动再拉这么多轮，避免文件一直在写的会话把轮询挂住。 */
const MAX_FOLLOW_UPS = 60
const FOLLOW_UP_DELAY_MS = 800
const FOLLOW_UP_MAX_DELAY_MS = 5000
/** 流断了退回轮询的周期；与 `since` 快路径配合，没变化时只传几十个字节。 */
const POLL_INTERVAL_MS = 15_000
/** 流连上但一直没帧（代理吞了 SSE）也退回轮询，别让侧栏像卡住一样。 */
const FIRST_FRAME_TIMEOUT_MS = 8_000

export interface SessionsListing extends Listing {
  /** 数据从哪来：流是常态，轮询是兜底。给界面一个提示位。 */
  source: 'stream' | 'poll'
}

interface LoadOptions {
  /** 后台刷新：沿用上一份列表与版本号，失败不把界面清空。 */
  background?: boolean
}

/** 流拿到的集合变成一份 Listing：列表的排序与筛选在下游做，这里只保证引用稳定。 */
function listingOf(root: string, collection: Collection, source: 'stream' | 'poll'): SessionsListing {
  return {
    root,
    sessions: [...collection.byId.values()],
    pendingDetails: collection.pendingDetails,
    truncated: collection.truncated,
    revision: collection.revision,
    heartbeatDetected: collection.heartbeatDetected,
    source,
  }
}

/**
 * 一个根目录下的会话列表：流优先，轮询兜底。
 *
 * 服务端每次连接必推一帧 `snapshot`，之后推 `upserted` / `removed`；集合只存当前值，
 * 断线期间的帧补不回来，所以流一断就退回 15 秒轮询（带 `since` 快路径），重连拿到
 * 快照再换回去。补明细不再靠前端追：服务端每 15 秒重扫并把补齐的明细直接推进流。
 */
export function useSessions(root: string | null, api: SessionsApi) {
  const [listing, setListing] = useState<SessionsListing | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const generation = useRef(0)
  const followUps = useRef(0)
  const revision = useRef<number | undefined>(undefined)
  /** 流的当前集合；轮询期间为 null，流连上拿到快照后换回。 */
  const collection = useRef<Collection | null>(null)
  const streaming = useRef(false)

  const load = useCallback(
    async (target: string, { background = false }: LoadOptions = {}) => {
      const current = ++generation.current
      if (!background) setLoading(true)
      try {
        const next = await api.fetchSessions(target, background ? revision.current : undefined)
        if (current !== generation.current) return
        setError(null)
        // 没变就什么都不做：列表引用不动，下游的分组与筛选都不会重算。
        if (next) {
          revision.current = next.revision
          setListing({ ...next, source: 'poll' })
        }
      } catch (failure) {
        if (current !== generation.current) return
        if (background) return
        setListing(null)
        setError(failure instanceof Error ? failure.message : String(failure))
      } finally {
        if (current === generation.current && !background) setLoading(false)
      }
    },
    [api],
  )

  // 换根目录：清掉上一份列表与版本号，整份重拉。
  useEffect(() => {
    followUps.current = 0
    revision.current = undefined
    collection.current = null
    streaming.current = false
    setListing(null)
    setError(null)
    if (root) void load(root)
  }, [root, load])

  // 补明细（只在轮询兜底时）：服务端每补一批版本号就变，这里隔一会再拉；一轮一轮往后退，
  // 上千个文件首次补齐时不会每 800ms 就重拉一次整份。流在用时补齐的明细直接推过来，不用追。
  useEffect(() => {
    if (!root || !listing || listing.source !== 'poll') return
    if (listing.pendingDetails === 0) return
    if (followUps.current >= MAX_FOLLOW_UPS) return
    const delay = Math.min(FOLLOW_UP_DELAY_MS * 2 ** followUps.current, FOLLOW_UP_MAX_DELAY_MS)
    const timer = setTimeout(() => {
      followUps.current += 1
      void load(root, { background: true })
    }, delay)
    return () => clearTimeout(timer)
  }, [root, listing, load])

  /**
   * 轮询兜底：只在流没在用时跑。流连上就停，断了再起。页面隐藏时跳过；
   * 后台刷新不置 loading，免得刷新按钮每 15 秒闪一次禁用态。
   */
  const [polling, setPolling] = useState(false)
  useEffect(() => {
    if (!root || !polling) return
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(root, { background: true })
    }, POLL_INTERVAL_MS)
    return () => clearInterval(timer)
  }, [root, polling, load])

  /**
   * 集合流。EventSource 自己会重连；这里只管三件事：首帧之前或出错时标成轮询，
   * 拿到快照后换回流，`upserted` / `removed` 按帧合并。
   */
  useEffect(() => {
    if (!root) return
    const source = new EventSource(api.collectionStreamUrl(root))
    let gotSnapshot = false
    const firstFrame = setTimeout(() => {
      if (!gotSnapshot) setPolling(true)
    }, FIRST_FRAME_TIMEOUT_MS)
    source.onopen = () => {
      // 连上但还没快照：先不动，等首帧。
    }
    source.onerror = () => {
      // EventSource 会自己重连；这期间靠轮询兜底。
      streaming.current = false
      setPolling(true)
    }
    source.onmessage = (event: MessageEvent<string>) => {
      const frame = parseCollectionFrame(event.data)
      if (!frame) return
      if (frame.type === 'snapshot') {
        gotSnapshot = true
        clearTimeout(firstFrame)
        streaming.current = true
        setPolling(false)
        setError(null)
        setLoading(false)
      }
      if (!streaming.current && frame.type !== 'snapshot') return
      const before = collection.current
      const next = applyFrame(before, frame)
      if (!next) return
      collection.current = next
      // 快照与轮询之间的 revision 不连续：轮询期间流可能推过更新的版本，以流为准。
      revision.current = next.revision
      // 帧是原地改的，集合对象引用不变；每次新建 Listing 让 React 感知到变化。
      setListing(listingOf(root, next, 'stream'))
    }
    return () => {
      clearTimeout(firstFrame)
      source.close()
      streaming.current = false
    }
  }, [root, api])

  const reload = useCallback(() => {
    if (!root) return
    followUps.current = 0
    void load(root)
  }, [root, load])

  return { listing, loading, error, reload }
}
