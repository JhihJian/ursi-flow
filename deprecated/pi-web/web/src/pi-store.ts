import { useMemo } from 'react'
import { create } from 'zustand'
import { ApiError, api } from './views/config/api/client'
import type { HomeCreateInput, HomeSummary } from './views/config/api/types'

/**
 * 全局唯一 Home 状态真源：home 清单、当前选中的 home 与写操作状态条。
 * 配置页、侧栏、状态栏与 TUI 工作区统一从这里读取，不再包双层 Context。
 */

const LEGACY_HOME_KEY = 'pi-manager.home'
let homeStorageKey = LEGACY_HOME_KEY

function loadHome(key = homeStorageKey): string {
  try {
    return localStorage.getItem(key) ?? localStorage.getItem(LEGACY_HOME_KEY) ?? ''
  } catch {
    return ''
  }
}

export function configureHomeStorageKey(key: string): void {
  if (homeStorageKey === key) return
  homeStorageKey = key
  const saved = loadHome(key)
  if (saved && !useAppStore.getState().homePath) {
    useAppStore.setState({ homePath: saved })
  }
}

export type FooterKind = 'idle' | 'busy' | 'ok' | 'error'

interface AppState {
  homePath: string
  homeValid: boolean | null
  homeChecking: boolean
  homeError: string | null
  footer: { kind: FooterKind; message: string }
  homes: HomeSummary[]
  homesLoading: boolean

  initHome: () => Promise<void>
  setHomePath: (path: string) => void
  confirmHome: (path: string) => Promise<boolean>
  refreshHomes: () => Promise<void>
  createHome: (input: HomeCreateInput) => Promise<string | null>
  updateHome: (id: string, patch: { name?: string; description?: string }) => Promise<string | null>
  removeHome: (id: string) => Promise<string | null>
  setFooter: (kind: FooterKind, message: string) => void
  clearFooter: () => void
  runWrite: (label: string, fn: () => Promise<void>) => Promise<boolean>
}

export const useAppStore = create<AppState>((set, get) => ({
  homePath: loadHome(),
  homeValid: null,
  homeChecking: false,
  homeError: null,
  footer: { kind: 'idle', message: '' },
  homes: [],
  homesLoading: false,

  async initHome() {
    void get().refreshHomes()
    const current = get().homePath || loadHome()
    if (current) {
      await get().confirmHome(current)
      return
    }
    try {
      const { default: fallback } = await api.homeDefaults()
      if (fallback) await get().confirmHome(fallback)
      else set({ homeError: '没有找到默认 pi home，请手动指定路径' })
    } catch (error) {
      set({ homeError: describeError(error) })
    }
  },

  async refreshHomes() {
    set({ homesLoading: true })
    try {
      const { homes } = await api.getHomes()
      set({ homes, homesLoading: false })
    } catch (error) {
      set({ homesLoading: false, footer: { kind: 'error', message: `读取 pi home 列表失败：${describeError(error)}` } })
    }
  },

  async createHome(input) {
    try {
      const { home } = await api.createHome(input)
      await get().refreshHomes()
      await get().confirmHome(home.path)
      return null
    } catch (error) {
      return describeError(error)
    }
  },

  async updateHome(id, patch) {
    try {
      await api.updateHome(id, patch)
      await get().refreshHomes()
      return null
    } catch (error) {
      return describeError(error)
    }
  },

  async removeHome(id) {
    try {
      const removed = get().homes.find((h) => h.id === id)
      await api.removeHome(id)
      await get().refreshHomes()
      if (removed && removed.path === get().homePath) {
        const next = get().homes.find((h) => h.valid)
        if (next) await get().confirmHome(next.path)
      }
      return null
    } catch (error) {
      return describeError(error)
    }
  },

  setHomePath(path: string) {
    set({ homePath: path, homeValid: null, homeError: null })
  },

  async confirmHome(path: string) {
    const trimmed = path.trim()
    if (!trimmed) return false
    set({ homeChecking: true, homeError: null })
    try {
      const check = await api.homeCheck(trimmed)
      const resolved = check.home || trimmed
      try {
        localStorage.setItem(homeStorageKey, resolved)
      } catch {
        /* ignore */
      }
      set({ homePath: resolved, homeValid: check.valid, homeChecking: false })
      void get().refreshHomes()
      return true
    } catch (error) {
      set({ homeChecking: false, homeValid: false, homeError: describeError(error) })
      return false
    }
  },

  setFooter(kind, message) {
    set({ footer: { kind, message } })
  },

  clearFooter() {
    set({ footer: { kind: 'idle', message: '' } })
  },

  async runWrite(label, fn) {
    set({ footer: { kind: 'busy', message: `${label}…` } })
    try {
      await fn()
      set({ footer: { kind: 'ok', message: `${label}完成` } })
      return true
    } catch (error) {
      set({ footer: { kind: 'error', message: `${label}失败：${describeError(error)}` } })
      return false
    }
  },
}))

/** 供侧栏、状态栏与 TUI 工作区读取当前 Home 概要的轻量选择器。 */
export function usePi() {
  const homes = useAppStore((s) => s.homes)
  const homesLoading = useAppStore((s) => s.homesLoading)
  const homePath = useAppStore((s) => s.homePath)
  const homeValid = useAppStore((s) => s.homeValid)
  const homeError = useAppStore((s) => s.homeError)

  const home = useMemo(() => homes.find((item) => item.path === homePath) ?? null, [homes, homePath])
  const loading = homesLoading && homes.length === 0
  const error = homeValid === false && homeError ? homeError : null
  return { home, homePath, loading, error }
}

export function describeError(error: unknown): string {
  if (error instanceof ApiError) return error.message
  if (error instanceof Error) return error.message
  return String(error)
}
