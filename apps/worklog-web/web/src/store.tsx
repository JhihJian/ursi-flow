import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import { createWorklogApi } from './api.ts'
import type {
  WorklogCheckReport,
  WorklogDetail,
  WorklogSummary,
  WorklogViewMode,
} from './types.ts'

export interface WorklogContextValue {
  rootDir: string
  items: WorklogSummary[]
  projects: string[]
  selectedId: string | null
  detail: WorklogDetail | null
  activeFile: string
  activeFileContent: string | null
  viewMode: WorklogViewMode
  filterStatus: string
  filterProject: string
  query: string
  checkReport: WorklogCheckReport | null
  loading: boolean
  detailLoading: boolean
  error: string | null
  setViewMode: (mode: WorklogViewMode) => void
  setFilterStatus: (status: string) => void
  setFilterProject: (project: string) => void
  setQuery: (q: string) => void
  selectWorklog: (id: string | null) => void
  openFile: (relPath: string) => Promise<void>
  refresh: () => Promise<void>
}

const WorklogContext = createContext<WorklogContextValue | null>(null)

export function WorklogProvider({
  baseUrl = '',
  children,
}: {
  baseUrl?: string
  children: ReactNode
}) {
  const api = useMemo(() => createWorklogApi(baseUrl), [baseUrl])

  const [rootDir, setRootDir] = useState('')
  const [items, setItems] = useState<WorklogSummary[]>([])
  const [projects, setProjects] = useState<string[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [detail, setDetail] = useState<WorklogDetail | null>(null)
  const [activeFile, setActiveFile] = useState('OUTLINE.md')
  const [activeFileContent, setActiveFileContent] = useState<string | null>(null)
  const [viewMode, setViewMode] = useState<WorklogViewMode>('daily')
  const [filterStatus, setFilterStatus] = useState('')
  const [filterProject, setFilterProject] = useState('')
  const [query, setQuery] = useState('')
  const [checkReport, setCheckReport] = useState<WorklogCheckReport | null>(null)
  const [loading, setLoading] = useState(false)
  const [detailLoading, setDetailLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const [listData, report] = await Promise.all([
        api.list({
          q: query.trim() || undefined,
          project: filterProject || undefined,
          status: filterStatus || undefined,
        }),
        api.check(),
      ])
      setRootDir(listData.dir)
      setItems(listData.items)
      setProjects(listData.projects)
      setCheckReport(report)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [api, filterProject, filterStatus, query])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const selectWorklog = useCallback(
    (id: string | null) => {
      setSelectedId(id)
      setActiveFile('OUTLINE.md')
      setActiveFileContent(null)
      if (!id) {
        setDetail(null)
        return
      }
      setDetailLoading(true)
      setError(null)
      api
        .detail(id)
        .then((data) => {
          setDetail(data)
        })
        .catch((err) => {
          setError(err instanceof Error ? err.message : String(err))
        })
        .finally(() => {
          setDetailLoading(false)
        })
    },
    [api],
  )

  const openFile = useCallback(
    async (relPath: string) => {
      if (!selectedId) return
      const clean = relPath.replace(/^\/+/, '')
      if (clean === 'OUTLINE.md') {
        setActiveFile('OUTLINE.md')
        setActiveFileContent(null)
        return
      }
      setDetailLoading(true)
      setError(null)
      try {
        const res = await api.file(selectedId, clean)
        setActiveFile(res.path)
        setActiveFileContent(res.content)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setDetailLoading(false)
      }
    },
    [api, selectedId],
  )

  const value = useMemo<WorklogContextValue>(
    () => ({
      rootDir,
      items,
      projects,
      selectedId,
      detail,
      activeFile,
      activeFileContent,
      viewMode,
      filterStatus,
      filterProject,
      query,
      checkReport,
      loading,
      detailLoading,
      error,
      setViewMode,
      setFilterStatus,
      setFilterProject,
      setQuery,
      selectWorklog,
      openFile,
      refresh,
    }),
    [
      rootDir,
      items,
      projects,
      selectedId,
      detail,
      activeFile,
      activeFileContent,
      viewMode,
      filterStatus,
      filterProject,
      query,
      checkReport,
      loading,
      detailLoading,
      error,
      selectWorklog,
      openFile,
      refresh,
    ],
  )

  return <WorklogContext.Provider value={value}>{children}</WorklogContext.Provider>
}

export function useWorklog(): WorklogContextValue {
  const ctx = useContext(WorklogContext)
  if (!ctx) throw new Error('useWorklog must be used inside WorklogProvider')
  return ctx
}
