import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react'
import type { EntityCard, EntityMeta, EntityProvider, EntityUri } from '@ursi/entity'
import { useOptionalShell, useOptionalWorkspace, type Selection, type ShellHandle } from '@ursi/workspace-shell'
import {
  aggregateObjects,
  resolveNeighborhood,
  type NeighborhoodResult,
} from './graph.ts'

export type CrossingViewMode = 'board' | 'graph'

export interface CrossingHostOptions {
  storageKey?: string
  providers: Record<string, EntityProvider>
  resolveSelectionUri?: (selection: Selection | null) => EntityUri | null
  onNavigateEntity?: (uri: EntityUri, shell: ShellHandle | null) => Promise<void> | void
  onOpenLocation?: (locationUri: string, shell: ShellHandle | null) => Promise<void> | void
}

interface CrossingContextValue {
  objects: EntityCard[]
  metas: EntityMeta[]
  errors: Array<{ app: string; message: string }>
  loading: boolean
  activeUri: EntityUri | null
  pinnedUri: EntityUri | null
  setPinnedUri: (uri: EntityUri | null) => void
  neighborhood: NeighborhoodResult | null
  neighborhoodLoading: boolean
  viewMode: CrossingViewMode
  setViewMode: (mode: CrossingViewMode) => void
  appFilter: string
  setAppFilter: (app: string) => void
  locationFilter: string
  setLocationFilter: (loc: string) => void
  queryFilter: string
  setQueryFilter: (q: string) => void
  refresh: () => Promise<void>
  navigateEntity: (uri: EntityUri) => Promise<void>
  openLocation: (locationUri: string) => Promise<void>
}

const CrossingContext = createContext<CrossingContextValue | null>(null)

function readStored(key: string, fallback: string): string {
  try {
    return window.localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

function saveStored(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value)
  } catch {
    // ignore storage errors
  }
}

export function CrossingProvider({
  options,
  externalTrigger,
  children,
}: {
  options: CrossingHostOptions
  externalTrigger?: { uri: EntityUri | null; seq: number }
  children: ReactNode
}) {
  const storagePrefix = options.storageKey ?? 'ursi.crossing'
  const workspace = useOptionalWorkspace()
  const shell = useOptionalShell()
  const selection = workspace?.selection ?? null

  const [pinnedUri, setPinnedUri] = useState<EntityUri | null>(null)
  const [viewMode, setViewModeState] = useState<CrossingViewMode>(() =>
    readStored(`${storagePrefix}.viewMode`, 'board') === 'graph' ? 'graph' : 'board',
  )
  const [appFilter, setAppFilterState] = useState<string>(() =>
    readStored(`${storagePrefix}.appFilter`, 'all'),
  )
  const [locationFilter, setLocationFilterState] = useState<string>(() =>
    readStored(`${storagePrefix}.locationFilter`, ''),
  )
  const [queryFilter, setQueryFilterState] = useState<string>('')

  const [objects, setObjects] = useState<EntityCard[]>([])
  const [metas, setMetas] = useState<EntityMeta[]>([])
  const [errors, setErrors] = useState<Array<{ app: string; message: string }>>([])
  const [loading, setLoading] = useState(false)

  const [neighborhood, setNeighborhood] = useState<NeighborhoodResult | null>(null)
  const [neighborhoodLoading, setNeighborhoodLoading] = useState(false)

  const setViewMode = useCallback(
    (mode: CrossingViewMode) => {
      setViewModeState(mode)
      saveStored(`${storagePrefix}.viewMode`, mode)
    },
    [storagePrefix],
  )
  const setAppFilter = useCallback(
    (app: string) => {
      setAppFilterState(app)
      saveStored(`${storagePrefix}.appFilter`, app)
    },
    [storagePrefix],
  )
  const setLocationFilter = useCallback(
    (loc: string) => {
      setLocationFilterState(loc)
      saveStored(`${storagePrefix}.locationFilter`, loc)
    },
    [storagePrefix],
  )
  const setQueryFilter = useCallback((q: string) => setQueryFilterState(q), [])

  const selectionUri = useMemo(
    () => (options.resolveSelectionUri ? options.resolveSelectionUri(selection) : null),
    [options, selection],
  )

  // 当左侧工作区选中变化时，清除手动固定以恢复自动跟随
  useEffect(() => {
    if (selectionUri) {
      setPinnedUri(null)
    }
  }, [selectionUri])

  useEffect(() => {
    if (externalTrigger && externalTrigger.seq > 0 && externalTrigger.uri) {
      setPinnedUri(externalTrigger.uri)
    }
  }, [externalTrigger])

  const activeUri = pinnedUri ?? selectionUri

  const refreshObjects = useCallback(async () => {
    setLoading(true)
    try {
      const res = await aggregateObjects(options.providers, {
        app: appFilter,
        locationUri: locationFilter.trim() || undefined,
        query: queryFilter.trim() || undefined,
      })
      setObjects(res.cards)
      setMetas(res.metas)
      setErrors(res.errors)
    } finally {
      setLoading(false)
    }
  }, [options.providers, appFilter, locationFilter, queryFilter])

  const refreshNeighborhood = useCallback(async () => {
    if (!activeUri) {
      setNeighborhood(null)
      return
    }
    setNeighborhoodLoading(true)
    try {
      const res = await resolveNeighborhood(options.providers, activeUri)
      setNeighborhood(res)
    } finally {
      setNeighborhoodLoading(false)
    }
  }, [options.providers, activeUri])

  const refresh = useCallback(async () => {
    await Promise.all([refreshObjects(), refreshNeighborhood()])
  }, [refreshObjects, refreshNeighborhood])

  useEffect(() => {
    void refreshObjects()
  }, [refreshObjects])

  useEffect(() => {
    void refreshNeighborhood()
  }, [refreshNeighborhood])

  useEffect(() => {
    if (externalTrigger && externalTrigger.seq > 0) {
      void refresh()
    }
  }, [externalTrigger, refresh])

  const navigateEntity = useCallback(
    async (uri: EntityUri) => {
      if (options.onNavigateEntity) {
        await options.onNavigateEntity(uri, shell)
      }
    },
    [options, shell],
  )

  const openLocation = useCallback(
    async (locationUri: string) => {
      if (options.onOpenLocation) {
        await options.onOpenLocation(locationUri, shell)
      }
    },
    [options, shell],
  )

  const value = useMemo<CrossingContextValue>(
    () => ({
      objects,
      metas,
      errors,
      loading,
      activeUri,
      pinnedUri,
      setPinnedUri,
      neighborhood,
      neighborhoodLoading,
      viewMode,
      setViewMode,
      appFilter,
      setAppFilter,
      locationFilter,
      setLocationFilter,
      queryFilter,
      setQueryFilter,
      refresh,
      navigateEntity,
      openLocation,
    }),
    [
      objects,
      metas,
      errors,
      loading,
      activeUri,
      pinnedUri,
      neighborhood,
      neighborhoodLoading,
      viewMode,
      setViewMode,
      appFilter,
      setAppFilter,
      locationFilter,
      setLocationFilter,
      queryFilter,
      setQueryFilter,
      refresh,
      navigateEntity,
      openLocation,
    ],
  )

  return <CrossingContext.Provider value={value}>{children}</CrossingContext.Provider>
}

export function useCrossing(): CrossingContextValue {
  const ctx = useContext(CrossingContext)
  if (!ctx) throw new Error('useCrossing 必须在 CrossingProvider 内使用')
  return ctx
}
