/**
 * draw-web 的模块 store：集合与画布清单、当前选中的画布，以及保存队列。
 *
 * 状态只有一个来源：服务端。本地 store 只持有「这次会话里已取回的快照 + 正在进行的请求」，
 * 保存走单通道防抖，切画布前先冲掉未落盘的改动，避免后一次保存覆盖前一次。
 */

import type { DrawApi, DrawBoard, DrawBoardSummary, DrawCollection } from './api.ts'

export interface DrawState {
  collections: DrawCollection[]
  boards: DrawBoardSummary[]
  /** 当前打开的画布；未打开时为 null。 */
  board: DrawBoard | null
  /** 列表里选中的画布 id，切到别的画布前用它标记。 */
  selectedBoardId: string | null
  loading: boolean
  /** 正在把一次改动写进服务端。 */
  saving: boolean
  /** 最近一次保存完成的时间，状态栏用它说明「已保存」。 */
  savedAt: number | null
  error: string | null
  /** 一次性提示，例如「已导出」。 */
  notice: string | null
}

export interface DrawController {
  getState: () => DrawState
  subscribe: (listener: () => void) => () => void
  refresh: () => Promise<void>
  selectBoard: (id: string | null) => Promise<void>
  createCollection: (input: { name: string; description?: string }) => Promise<DrawCollection>
  updateCollection: (
    id: string,
    patch: { name?: string; description?: string },
  ) => Promise<DrawCollection>
  deleteCollection: (id: string, cascade: boolean) => Promise<void>
  createBoard: (input: { collectionId: string; title: string }) => Promise<DrawBoard>
  renameBoard: (id: string, title: string) => Promise<void>
  moveBoard: (id: string, collectionId: string) => Promise<void>
  deleteBoard: (id: string) => Promise<void>
  /** 编辑器改动：立即进队列，防抖后写服务端。 */
  queueScene: (scene: string, elementCount: number) => void
  /** 冲掉队列：切画布、卸载、手动保存都走它。 */
  flush: () => Promise<void>
  setNotice: (notice: string | null) => void
}

const SAVE_DEBOUNCE_MS = 800

export function createDrawController(api: DrawApi, opts?: { saveDebounceMs?: number }): DrawController {
  const debounceMs = opts?.saveDebounceMs ?? SAVE_DEBOUNCE_MS
  const listeners = new Set<() => void>()
  let state: DrawState = {
    collections: [],
    boards: [],
    board: null,
    selectedBoardId: null,
    loading: false,
    saving: false,
    savedAt: null,
    error: null,
    notice: null,
  }

  let pendingScene: { boardId: string; scene: string; elementCount: number } | null = null
  let timer: ReturnType<typeof setTimeout> | null = null
  let saving: Promise<void> | null = null

  function emit(): void {
    for (const listener of listeners) listener()
  }

  function patch(partial: Partial<DrawState>): void {
    state = { ...state, ...partial }
    emit()
  }

  function fail(error: unknown): void {
    patch({ error: error instanceof Error ? error.message : String(error) })
  }

  async function loadLists(): Promise<void> {
    const [collections, boards] = await Promise.all([api.listCollections(), api.listBoards()])
    patch({ collections, boards })
  }

  async function writePending(): Promise<void> {
    const pending = pendingScene
    if (!pending) return
    pendingScene = null
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    // 画布可能在排队期间被关掉或删掉：那一份改动直接丢弃。
    if (state.board?.id !== pending.boardId) return
    patch({ saving: true, error: null })
    try {
      const board = await api.updateBoard(pending.boardId, {
        scene: pending.scene,
        elementCount: pending.elementCount,
      })
      patch({
        board: state.board?.id === board.id ? { ...state.board, ...board } : state.board,
        boards: state.boards.map((item) =>
          item.id === board.id
            ? { ...item, elementCount: board.elementCount, updatedAt: board.updatedAt }
            : item,
        ),
        saving: false,
        savedAt: Date.now(),
      })
    } catch (error) {
      patch({ saving: false })
      fail(error)
    }
  }

  const controller: DrawController = {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },

    async refresh() {
      patch({ loading: true, error: null })
      try {
        await loadLists()
        patch({ loading: false })
      } catch (error) {
        patch({ loading: false })
        fail(error)
      }
    },

    async selectBoard(id) {
      await controller.flush()
      if (id === null) {
        patch({ board: null, selectedBoardId: null, savedAt: null })
        return
      }
      if (state.board?.id === id) {
        patch({ selectedBoardId: id })
        return
      }
      patch({ loading: true, error: null, selectedBoardId: id })
      try {
        const board = await api.getBoard(id)
        patch({ board, loading: false, savedAt: null })
      } catch (error) {
        patch({ loading: false, selectedBoardId: null })
        fail(error)
      }
    },

    async createCollection(input) {
      const collection = await api.createCollection(input)
      await loadLists()
      return collection
    },

    async updateCollection(id, changes) {
      const collection = await api.updateCollection(id, changes)
      await loadLists()
      return collection
    },

    async deleteCollection(id, cascade) {
      await api.deleteCollection(id, cascade)
      if (state.board?.collectionId === id) {
        patch({ board: null, selectedBoardId: null })
      }
      await loadLists()
    },

    async createBoard(input) {
      await controller.flush()
      const board = await api.createBoard({ ...input, scene: '{}', elementCount: 0 })
      await loadLists()
      patch({ board, selectedBoardId: board.id })
      return board
    },

    async renameBoard(id, title) {
      const board = await api.updateBoard(id, { title })
      await loadLists()
      if (state.board?.id === id) patch({ board: { ...state.board, title: board.title } })
    },

    async moveBoard(id, collectionId) {
      const board = await api.updateBoard(id, { collectionId })
      await loadLists()
      if (state.board?.id === id) patch({ board: { ...state.board, collectionId: board.collectionId } })
    },

    async deleteBoard(id) {
      await controller.flush()
      await api.deleteBoard(id)
      await loadLists()
      if (state.board?.id === id) patch({ board: null, selectedBoardId: null })
    },

    queueScene(scene, elementCount) {
      const current = state.board
      if (!current) return
      pendingScene = { boardId: current.id, scene, elementCount }
      // 这里不改状态、不发通知：Excalidraw 的 onChange 在编辑期间非常频繁，
      // 每帧都 notify 会把宿主和编辑器一起重渲染，还会把「保存中」永远点亮。
      // 落盘过程中的状态变化只在 writePending 里发一次。
      //
      // 已经在排队的就不重置计时器：持续编辑时也要保证每 debounceMs 落一次盘，
      // 否则一直不停手就永远等不到那一次 flush。
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        void controller.flush()
      }, debounceMs)
    },

    async flush() {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      if (saving) await saving
      if (!pendingScene) return
      saving = writePending()
      try {
        await saving
      } finally {
        saving = null
      }
    },

    setNotice(notice) {
      patch({ notice })
    },
  }

  return controller
}

/** 场景文本里数一遍非删除元素，列表上的计数不必额外解析整份 JSON。 */
export function countElements(scene: string): number {
  try {
    const parsed = JSON.parse(scene) as { elements?: unknown }
    if (!Array.isArray(parsed.elements)) return 0
    return parsed.elements.filter((element) => {
      const candidate = element as { isDeleted?: boolean }
      return !candidate.isDeleted
    }).length
  } catch {
    return 0
  }
}
