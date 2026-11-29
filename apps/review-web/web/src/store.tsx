import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createApi, type Api, type DaySummary, type SessionExtract, type SessionSummary } from './api'

/**
 * 模块内共享状态：日期、当日会话、已打开的会话正文。
 * 选中哪条会话不在这里：独立入口存在自己的 state 里，接入工作区外壳时存在外壳的全局选中里，
 * 两处都只通过 `useSessionDetail(selected)` 拉正文，模块内不留第二份「当前选中」。
 */
export interface ReviewStore {
  api: Api
  days: DaySummary[] | null
  daysError: string | null
  day: string | null
  /** 换一天。详情缓存保留，切回来不重新请求。 */
  pickDay: (day: string) => void
  sessions: SessionSummary[] | null
  sessionsError: string | null
  detail: SessionExtract | null
  detailError: string | null
  /** 由选中的会话驱动，传 null 清空详情。 */
  readDetail: (id: string | null) => void
}

const ReviewContext = createContext<ReviewStore | null>(null)

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function ReviewProvider({
  apiBaseUrl = '/api',
  initialDay,
  children,
}: {
  apiBaseUrl?: string
  /** 指定初始日期；不给就用有活动的最后一天。 */
  initialDay?: string | null
  children: ReactNode
}) {
  const api = useMemo(() => createApi(apiBaseUrl), [apiBaseUrl])
  const [days, setDays] = useState<DaySummary[] | null>(null)
  const [daysError, setDaysError] = useState<string | null>(null)
  const [day, setDay] = useState<string | null>(initialDay ?? null)
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [detail, setDetail] = useState<SessionExtract | null>(null)
  const [detailError, setDetailError] = useState<string | null>(null)
  const cache = useRef(new Map<string, SessionExtract>())

  useEffect(() => {
    let cancelled = false
    api
      .days()
      .then((list) => {
        if (cancelled) return
        setDays(list)
        setDay((cur) => cur ?? list.at(-1)?.day ?? null)
      })
      .catch((error: unknown) => {
        if (!cancelled) setDaysError(messageOf(error))
      })
    return () => {
      cancelled = true
    }
  }, [api])

  useEffect(() => {
    if (!day) return
    let cancelled = false
    setSessions(null)
    setSessionsError(null)
    api
      .sessions(day)
      .then((list) => {
        if (!cancelled) setSessions(list)
      })
      .catch((error: unknown) => {
        if (!cancelled) setSessionsError(messageOf(error))
      })
    return () => {
      cancelled = true
    }
  }, [api, day])

  const readDetail = useCallback(
    (id: string | null) => {
      if (!id || !day) {
        setDetail(null)
        setDetailError(null)
        return
      }
      const hit = cache.current.get(id)
      if (hit) {
        setDetail(hit)
        setDetailError(null)
        return
      }
      let cancelled = false
      setDetailError(null)
      api
        .one(day, id)
        .then((full) => {
          cache.current.set(full.id, full)
          if (!cancelled) setDetail(full)
        })
        .catch((error: unknown) => {
          if (!cancelled) setDetailError(messageOf(error))
        })
      return () => {
        cancelled = true
      }
    },
    [api, day],
  )

  const value = useMemo<ReviewStore>(
    () => ({
      api,
      days,
      daysError,
      day,
      pickDay: setDay,
      sessions,
      sessionsError,
      detail,
      detailError,
      readDetail,
    }),
    [api, days, daysError, day, sessions, sessionsError, detail, detailError, readDetail],
  )

  return <ReviewContext.Provider value={value}>{children}</ReviewContext.Provider>
}

export function useReview(): ReviewStore {
  const store = useContext(ReviewContext)
  if (!store) throw new Error('review 模块缺少 ReviewProvider')
  return store
}

/** 选中哪条会话就拉哪条正文；两处入口共用这一个副作用。 */
export function useSessionDetail(selected: string | null): {
  detail: SessionExtract | null
  detailError: string | null
} {
  const { detail, detailError, readDetail } = useReview()
  useEffect(() => readDetail(selected), [readDetail, selected])
  return { detail, detailError }
}
