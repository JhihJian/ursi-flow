import { mkdirSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * draw-web 的数据归属：白板集合与画布都在自己的工作台状态目录里，落一个 sqlite 库。
 *
 * 画布场景由 Excalidraw 序列化后的 JSON 文本整块保存，服务端不解析它的内部结构，
 * 只保证「按 id 取回同一份文本」。这样 Excalidraw 升级场景格式时服务端不用动。
 */

const URSI_HOME =
  process.env.URSI_HOME ?? process.env.URSI_DATA_DIR ?? path.join(os.homedir(), '.ursi')

export const DEFAULT_DB_PATH =
  process.env.DRAW_WEB_DB ?? path.join(URSI_HOME, 'draw-web', 'draw.db')

/** 默认集合的名字：没有任何集合时自动建一个，画布总归有地方放。 */
export const DEFAULT_COLLECTION_NAME = '未分组'

export interface Collection {
  id: string
  name: string
  description: string
  createdAt: string
  updatedAt: string
}

export interface BoardSummary {
  id: string
  collectionId: string
  title: string
  /** 场景里的非删除元素数，由客户端在保存时给出，用于列表展示。 */
  elementCount: number
  createdAt: string
  updatedAt: string
}

export interface Board extends BoardSummary {
  /** Excalidraw 场景 JSON 文本（元素、appState、files）。 */
  scene: string
}

export interface BoardPatch {
  title?: string
  collectionId?: string
  scene?: string
  elementCount?: number
}

export class DrawStoreError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export interface DrawStore {
  dbPath: string
  /** 按名字排序，附带每个集合的画布数。 */
  listCollections(): Array<Collection & { boardCount: number }>
  getCollection(id: string): Collection | null
  createCollection(name: string, description: string): Collection
  updateCollection(id: string, patch: { name?: string; description?: string }): Collection
  /** 集合非空时抛 409；`cascade` 为真时连画布一起删。 */
  deleteCollection(id: string, cascade: boolean): void
  listBoards(collectionId?: string): BoardSummary[]
  getBoard(id: string): Board | null
  createBoard(input: { collectionId: string; title: string; scene: string; elementCount: number }): Board
  updateBoard(id: string, patch: BoardPatch): Board
  deleteBoard(id: string): void
  close(): void
}

const COLLECTION_COLUMNS =
  'id, name, description, created_at AS createdAt, updated_at AS updatedAt'
const BOARD_COLUMNS =
  'id, collection_id AS collectionId, title, element_count AS elementCount, created_at AS createdAt, updated_at AS updatedAt'

function nowIso(): string {
  return new Date().toISOString()
}

/** id 前缀区分两类实体，日志与 URL 里一眼能看出来。 */
function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`
}

/** 名称与标题都是人写的一行字：去掉首尾空白，拒绝空串，超长直接截到 200 字。 */
function normalizeLabel(value: unknown, field: string, max = 200): string {
  if (typeof value !== 'string') throw new DrawStoreError(400, 'bad_request', `${field} 必须是字符串`)
  const trimmed = value.trim()
  if (!trimmed) throw new DrawStoreError(400, 'bad_request', `${field} 不能为空`)
  return trimmed.slice(0, max)
}

export function createDrawStore(dbPath: string = DEFAULT_DB_PATH): DrawStore {
  if (dbPath !== ':memory:') mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true })
  const db = new DatabaseSync(dbPath)
  // 外键约束默认关闭，删集合时靠它挡住悬挂画布。
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(`
    CREATE TABLE IF NOT EXISTS collections (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS boards (
      id TEXT PRIMARY KEY,
      collection_id TEXT NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      scene TEXT NOT NULL DEFAULT '{}',
      element_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS boards_collection ON boards(collection_id);
  `)

  const selectCollections = db.prepare(`
    SELECT ${COLLECTION_COLUMNS},
      (SELECT COUNT(*) FROM boards WHERE boards.collection_id = collections.id) AS boardCount
    FROM collections
    ORDER BY name COLLATE NOCASE
  `)
  const selectCollection = db.prepare(`SELECT ${COLLECTION_COLUMNS} FROM collections WHERE id = ?`)
  const countCollections = db.prepare('SELECT COUNT(*) AS total FROM collections')
  const insertCollection = db.prepare(
    'INSERT INTO collections (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
  )
  const updateCollectionStmt = db.prepare(
    'UPDATE collections SET name = ?, description = ?, updated_at = ? WHERE id = ?',
  )
  const deleteCollectionStmt = db.prepare('DELETE FROM collections WHERE id = ?')
  const selectBoards = db.prepare(
    `SELECT ${BOARD_COLUMNS} FROM boards WHERE collection_id = ? ORDER BY updated_at DESC`,
  )
  const selectAllBoards = db.prepare(`SELECT ${BOARD_COLUMNS} FROM boards ORDER BY updated_at DESC`)
  const selectBoard = db.prepare(`SELECT ${BOARD_COLUMNS}, scene FROM boards WHERE id = ?`)
  const insertBoard = db.prepare(
    'INSERT INTO boards (id, collection_id, title, scene, element_count, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  )
  const updateBoardStmt = db.prepare(
    'UPDATE boards SET title = ?, collection_id = ?, scene = ?, element_count = ?, updated_at = ? WHERE id = ?',
  )
  const deleteBoardStmt = db.prepare('DELETE FROM boards WHERE id = ?')

  function getCollection(id: string): Collection | null {
    return (selectCollection.get(id) as unknown as Collection | undefined) ?? null
  }

  function requireCollection(id: string): Collection {
    const found = getCollection(id)
    if (!found) throw new DrawStoreError(404, 'not_found', `集合 ${id} 不存在`)
    return found
  }

  function getBoard(id: string): Board | null {
    return (selectBoard.get(id) as unknown as Board | undefined) ?? null
  }

  // 首次打开库时给一个默认集合，前端不必处理「一个集合都没有」的形态。
  // 计数必须用不带参数的 COUNT：`selectCollection` 带 `WHERE id = ?`，空参调用不报错但永远查不到行。
  const total = countCollections.get() as unknown as { total: number }
  if (total.total === 0) {
    const now = nowIso()
    insertCollection.run(newId('col'), DEFAULT_COLLECTION_NAME, '', now, now)
  }

  return {
    dbPath,

    listCollections() {
      return selectCollections.all() as unknown as Array<Collection & { boardCount: number }>
    },

    getCollection,

    createCollection(name, description) {
      const id = newId('col')
      const now = nowIso()
      insertCollection.run(id, normalizeLabel(name, 'name'), description.slice(0, 500), now, now)
      return requireCollection(id)
    },

    updateCollection(id, patch) {
      const current = requireCollection(id)
      const name = patch.name === undefined ? current.name : normalizeLabel(patch.name, 'name')
      const description =
        patch.description === undefined ? current.description : patch.description.slice(0, 500)
      updateCollectionStmt.run(name, description, nowIso(), id)
      return requireCollection(id)
    },

    deleteCollection(id, cascade) {
      requireCollection(id)
      const count = (selectBoards.all(id) as unknown as BoardSummary[]).length
      if (count > 0 && !cascade) {
        throw new DrawStoreError(409, 'collection_not_empty', `集合里还有 ${count} 个画布`)
      }
      deleteCollectionStmt.run(id)
    },

    listBoards(collectionId) {
      const rows = collectionId
        ? (selectBoards.all(collectionId) as unknown as BoardSummary[])
        : (selectAllBoards.all() as unknown as BoardSummary[])
      return rows
    },

    getBoard,

    createBoard(input) {
      requireCollection(input.collectionId)
      const id = newId('brd')
      const now = nowIso()
      insertBoard.run(
        id,
        input.collectionId,
        normalizeLabel(input.title, 'title'),
        input.scene,
        input.elementCount,
        now,
        now,
      )
      return getBoard(id)!
    },

    updateBoard(id, patch) {
      const current = getBoard(id)
      if (!current) throw new DrawStoreError(404, 'not_found', `画布 ${id} 不存在`)
      const title = patch.title === undefined ? current.title : normalizeLabel(patch.title, 'title')
      const collectionId = patch.collectionId ?? current.collectionId
      if (patch.collectionId !== undefined) requireCollection(patch.collectionId)
      const scene = patch.scene ?? current.scene
      const elementCount = patch.elementCount ?? current.elementCount
      updateBoardStmt.run(title, collectionId, scene, elementCount, nowIso(), id)
      return getBoard(id)!
    },

    deleteBoard(id) {
      const result = deleteBoardStmt.run(id)
      if (result.changes === 0) throw new DrawStoreError(404, 'not_found', `画布 ${id} 不存在`)
    },

    close() {
      db.close()
    },
  }
}
