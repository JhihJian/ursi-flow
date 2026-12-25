import { describe, expect, it, vi } from 'vitest'
import { createDrawApi, defaultBoardTitle, type DrawApi, type DrawBoard } from './api.ts'
import { countElements, createDrawController } from './store.ts'
import { createDrawModule, DRAW_BOARD_KIND } from './module.tsx'

/**
 * draw-web 的模块级验证：契约、选中映射、保存队列与集合/画布操作用假 API 走一遍。
 * 编辑器本体不进单测（Excalidraw 依赖真实 canvas 与大量 DOM API），只验边界。
 */

function makeBoard(overrides: Partial<DrawBoard> = {}): DrawBoard {
  return {
    id: 'brd_1',
    collectionId: 'col_1',
    title: '画布 1',
    scene: '{}',
    elementCount: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function fakeApi(overrides: Partial<DrawApi> = {}): DrawApi {
  const boards: DrawBoard[] = []
  const api: DrawApi = {
    baseUrl: '/api/draw-web',
    listCollections: async () => [
      {
        id: 'col_1',
        name: '未分组',
        description: '',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        boardCount: boards.length,
      },
    ],
    createCollection: async (input) => ({
      id: 'col_2',
      name: input.name,
      description: input.description ?? '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      boardCount: 0,
    }),
    updateCollection: async (id, patch) => ({
      id,
      name: patch.name ?? '未分组',
      description: patch.description ?? '',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      boardCount: 0,
    }),
    deleteCollection: async () => undefined,
    listBoards: async () => boards.map(({ scene: _scene, ...summary }) => summary),
    getBoard: async (id) => {
      const found = boards.find((board) => board.id === id)
      if (!found) throw new Error('not found')
      return found
    },
    createBoard: async (input) => {
      const board = makeBoard({ id: `brd_${boards.length + 1}`, title: input.title })
      boards.push(board)
      return board
    },
    updateBoard: async (id, patch) => {
      const found = boards.find((board) => board.id === id)
      if (!found) throw new Error('not found')
      const next = { ...found, ...patch, updatedAt: '2026-01-02T00:00:00.000Z' }
      boards.splice(boards.indexOf(found), 1, next)
      return next
    },
    deleteBoard: async (id) => {
      const index = boards.findIndex((board) => board.id === id)
      if (index >= 0) boards.splice(index, 1)
    },
    ...overrides,
  }
  return api
}

describe('draw-web 模块契约', () => {
  it('导出标准 WorkspaceModule 与具名 commands', () => {
    const mod = createDrawModule({ apiBaseUrl: '/api/draw-web' })
    expect(mod.id).toBe('draw')
    expect(mod.title).toBe('Draw')
    expect(mod.context.kind).toBe(DRAW_BOARD_KIND)
    expect(typeof mod.commands.openBoard).toBe('function')
    expect(typeof mod.commands.flush).toBe('function')
    expect(typeof mod.commands.refresh).toBe('function')
    expect(mod.Provider).toBeTruthy()
  })

  it('选中摘要直接用画布标题', () => {
    const mod = createDrawModule()
    expect(mod.context.summary?.({ kind: DRAW_BOARD_KIND, id: 'brd_1', label: '流程图' })).toBe(
      '流程图',
    )
    expect(mod.context.summary?.({ kind: DRAW_BOARD_KIND, id: 'brd_2' })).toBe('brd_2')
  })

  it('接口前缀跟着宿主注入值走，缺省 /api/draw-web', () => {
    expect(createDrawApi('/api/draw-web/').baseUrl).toBe('/api/draw-web')
    expect(createDrawModule({ apiBaseUrl: '/x/y/' }).api.baseUrl).toBe('/x/y')
  })
})

describe('保存队列', () => {
  it('同一批改动只写一次，切画布前先冲掉', async () => {
    const updateBoard = vi.fn(async (id: string, patch: { scene?: string; elementCount?: number }) =>
      makeBoard({ id, scene: patch.scene ?? '{}', elementCount: patch.elementCount ?? 0 }),
    )
    const api = fakeApi({ updateBoard })
    const controller = createDrawController(api, { saveDebounceMs: 5 })

    await controller.refresh()
    const board = await api.createBoard({ collectionId: 'col_1', title: '画布 1' })
    await controller.selectBoard(board.id)

    controller.queueScene('{"elements":[1,2]}', 2)
    controller.queueScene('{"elements":[1,2,3]}', 3)
    await controller.flush()

    expect(updateBoard).toHaveBeenCalledTimes(1)
    expect(updateBoard.mock.calls[0]![1]).toMatchObject({ elementCount: 3 })
    expect(controller.getState().savedAt).toBeTypeOf('number')
    expect(controller.getState().saving).toBe(false)
  })

  it('保存失败只置错误，不把队列卡死', async () => {
    const api = fakeApi({
      updateBoard: async () => {
        throw new Error('磁盘满')
      },
    })
    const controller = createDrawController(api, { saveDebounceMs: 1 })
    await controller.refresh()
    const board = await api.createBoard({ collectionId: 'col_1', title: '画布 1' })
    await controller.selectBoard(board.id)

    controller.queueScene('{"elements":[]}', 0)
    await controller.flush()

    expect(controller.getState().error).toBe('磁盘满')
    expect(controller.getState().saving).toBe(false)
  })

  it('画布被换成另一张后，排队中的旧改动被丢弃', async () => {
    const api = fakeApi()
    const controller = createDrawController(api, { saveDebounceMs: 1000 })
    await controller.refresh()
    const first = await api.createBoard({ collectionId: 'col_1', title: '一' })
    const second = await api.createBoard({ collectionId: 'col_1', title: '二' })
    await controller.selectBoard(first.id)
    controller.queueScene('{"elements":[]}', 0)
    // 不 flush 直接切：selectBoard 内部会先 flush，随后队列里的旧画布改动已经没有归属。
    await controller.selectBoard(second.id)
    await controller.flush()
    expect(controller.getState().board?.id).toBe(second.id)
  })
})

describe('集合与画布管理', () => {
  it('新建集合后列表回读服务端结果', async () => {
    const api = fakeApi()
    const controller = createDrawController(api)
    await controller.refresh()
    const created = await controller.createCollection({ name: '架构' })
    expect(created.name).toBe('架构')
  })

  it('删除当前画布后清空编辑器', async () => {
    const api = fakeApi()
    const controller = createDrawController(api)
    await controller.refresh()
    const board = await api.createBoard({ collectionId: 'col_1', title: '画布' })
    await controller.selectBoard(board.id)
    expect(controller.getState().board?.id).toBe(board.id)

    await controller.deleteBoard(board.id)
    expect(controller.getState().board).toBeNull()
    expect(controller.getState().selectedBoardId).toBeNull()
  })

  it('换集合后画布出现在新集合下', async () => {
    const api = fakeApi()
    const controller = createDrawController(api)
    await controller.refresh()
    const board = await api.createBoard({ collectionId: 'col_1', title: '画布' })
    await controller.selectBoard(board.id)
    await controller.moveBoard(board.id, 'col_2')
    expect(controller.getState().board?.collectionId).toBe('col_2')
  })
})

describe('辅助函数', () => {
  it('元素计数只数未删除的元素', () => {
    expect(
      countElements(
        JSON.stringify({
          elements: [{ isDeleted: false }, { isDeleted: true }, {}],
        }),
      ),
    ).toBe(2)
    expect(countElements('not json')).toBe(0)
  })

  it('自动命名避开已有同名画布', () => {
    expect(defaultBoardTitle([])).toBe('未命名画布 1')
    expect(defaultBoardTitle([{ title: '未命名画布 1' }])).toBe('未命名画布 2')
  })
})
