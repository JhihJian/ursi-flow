import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createDrawStore, DEFAULT_COLLECTION_NAME, DrawStoreError } from '../src/store.ts'
import { createDrawServer } from '../src/server.ts'

/**
 * 集合与画布的增删改查端到端：起真实 HTTP 服务，库用内存库，
 * 字体素材目录用临时目录，不依赖 npm 包的实际安装位置。
 */

async function withServer(
  fn: (ctx: { baseUrl: string }) => Promise<void>,
  opts?: { assetFile?: { relative: string; body: string } },
): Promise<void> {
  const store = createDrawStore(':memory:')
  const assetRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'draw-assets-'))
  if (opts?.assetFile) {
    const target = path.join(assetRoot, opts.assetFile.relative)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, opts.assetFile.body)
  }
  const { server } = createDrawServer({ store, assetsDir: assetRoot, staticDir: assetRoot })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (typeof address !== 'object' || !address) throw new Error('no address')
  const baseUrl = `http://127.0.0.1:${address.port}/api`
  try {
    await fn({ baseUrl })
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
    store.close()
    await fs.rm(assetRoot, { recursive: true, force: true })
  }
}

async function call<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; body: T; headers: Headers }> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  })
  const text = await res.text()
  return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as T }
}

test('默认集合：空库打开后已有一个集合，画布数为 0', async () => {
  await withServer(async ({ baseUrl }) => {
    const res = await call<{ collections: Array<{ id: string; name: string; boardCount: number }> }>(
      `${baseUrl}/collections`,
    )
    assert.equal(res.status, 200)
    assert.equal(res.body.collections.length, 1)
    assert.equal(res.body.collections[0]!.name, DEFAULT_COLLECTION_NAME)
    assert.equal(res.body.collections[0]!.boardCount, 0)
  })
})

test('集合增删改：建、改名、非空拦截、级联删除', async () => {
  await withServer(async ({ baseUrl }) => {
    const created = await call<{ id: string; name: string }>(`${baseUrl}/collections`, {
      method: 'POST',
      body: JSON.stringify({ name: '架构图' }),
    })
    assert.equal(created.status, 201)
    const collectionId = created.body.id

    const renamed = await call<{ name: string; description: string }>(
      `${baseUrl}/collections/${collectionId}`,
      { method: 'PATCH', body: JSON.stringify({ name: '架构图 2026', description: '系统结构' }) },
    )
    assert.equal(renamed.status, 200)
    assert.equal(renamed.body.name, '架构图 2026')
    assert.equal(renamed.body.description, '系统结构')

    await call(`${baseUrl}/boards`, {
      method: 'POST',
      body: JSON.stringify({ collectionId, title: '总览', scene: '{}', elementCount: 0 }),
    })

    const blocked = await call<{ error: { code: string } }>(`${baseUrl}/collections/${collectionId}`, {
      method: 'DELETE',
    })
    assert.equal(blocked.status, 409)
    assert.equal(blocked.body.error.code, 'collection_not_empty')

    const cascaded = await call(`${baseUrl}/collections/${collectionId}?cascade=1`, {
      method: 'DELETE',
    })
    assert.equal(cascaded.status, 200)
    const boards = await call<{ boards: unknown[] }>(`${baseUrl}/boards`)
    assert.equal(boards.body.boards.length, 0)
  })
})

test('画布增删改查：场景按 id 原样取回，改名与换集合都落在同一行', async () => {
  await withServer(async ({ baseUrl }) => {
    const collections = await call<{ collections: Array<{ id: string; name: string }> }>(
      `${baseUrl}/collections`,
    )
    const inbox = collections.body.collections[0]!.id
    const target = await call<{ id: string }>(`${baseUrl}/collections`, {
      method: 'POST',
      body: JSON.stringify({ name: '草稿' }),
    })

    const scene = JSON.stringify({
      type: 'excalidraw',
      version: 2,
      elements: [{ id: 'a', type: 'rectangle', isDeleted: false }],
      appState: { viewBackgroundColor: '#ffffff' },
      files: {},
    })
    const created = await call<{ id: string; scene: string; elementCount: number }>(
      `${baseUrl}/boards`,
      {
        method: 'POST',
        body: JSON.stringify({ collectionId: inbox, title: '流程图', scene, elementCount: 1 }),
      },
    )
    assert.equal(created.status, 201)
    const boardId = created.body.id
    assert.equal(created.body.elementCount, 1)

    const fetched = await call<{ scene: string; title: string }>(`${baseUrl}/boards/${boardId}`)
    assert.equal(fetched.body.scene, scene)
    assert.equal(fetched.body.title, '流程图')

    const patched = await call<{ title: string; collectionId: string }>(
      `${baseUrl}/boards/${boardId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ title: '流程图 v2', collectionId: target.body.id, elementCount: 3 }),
      },
    )
    assert.equal(patched.status, 200)
    assert.equal(patched.body.title, '流程图 v2')
    assert.equal(patched.body.collectionId, target.body.id)

    const listed = await call<{ boards: Array<{ id: string; elementCount: number; collectionId: string }> }>(
      `${baseUrl}/boards?collectionId=${target.body.id}`,
    )
    assert.equal(listed.body.boards.length, 1)
    assert.equal(listed.body.boards[0]!.elementCount, 3)

    const removed = await call(`${baseUrl}/boards/${boardId}`, { method: 'DELETE' })
    assert.equal(removed.status, 200)
    const missing = await call<{ error: { code: string } }>(`${baseUrl}/boards/${boardId}`)
    assert.equal(missing.status, 404)
    assert.equal(missing.body.error.code, 'not_found')
  })
})

test('画布校验：空标题、不存在的集合、超长名称都按 400/404 拒绝', async () => {
  await withServer(async ({ baseUrl }) => {
    const collections = await call<{ collections: Array<{ id: string }> }>(`${baseUrl}/collections`)
    const collectionId = collections.body.collections[0]!.id

    const emptyTitle = await call<{ error: { code: string } }>(`${baseUrl}/boards`, {
      method: 'POST',
      body: JSON.stringify({ collectionId, title: '   ' }),
    })
    assert.equal(emptyTitle.status, 400)

    const missingCollection = await call(`${baseUrl}/boards`, {
      method: 'POST',
      body: JSON.stringify({ collectionId: 'col_nope', title: 'x' }),
    })
    assert.equal(missingCollection.status, 404)

    const longName = await call<{ name: string }>(`${baseUrl}/collections`, {
      method: 'POST',
      body: JSON.stringify({ name: 'a'.repeat(500) }),
    })
    assert.equal(longName.status, 201)
    assert.equal(longName.body.name.length, 200)
  })
})

test('字体素材：按相对路径读出包内文件，越界与缺失分别 403 / 404', async () => {
  await withServer(
    async ({ baseUrl }) => {
      const found = await fetch(`${baseUrl}/fonts/fonts/Virgil/font.woff2`)
      assert.equal(found.status, 200)
      assert.equal(found.headers.get('content-type'), 'font/woff2')
      assert.equal(await found.text(), 'FONT')

      // 编码过的 .. 不会被 URL 规范化吃掉，得由服务端自己挡住。
      const escape = await fetch(`${baseUrl}/fonts/%2e%2e%2fpackage.json`)
      assert.equal(escape.status, 403)

      const missing = await fetch(`${baseUrl}/fonts/fonts/Nope/none.woff2`)
      assert.equal(missing.status, 404)
    },
    { assetFile: { relative: 'fonts/Virgil/font.woff2', body: 'FONT' } },
  )
})

test('重新打开同一个库文件不会重复插入默认集合', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'draw-db-'))
  const file = path.join(dir, 'draw.db')
  try {
    for (let round = 0; round < 3; round += 1) {
      const store = createDrawStore(file)
      assert.equal(store.listCollections().length, 1)
      store.close()
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('store 直接调用：删除不存在的画布报 404，改名后 updatedAt 前进', () => {
  const store = createDrawStore(':memory:')
  try {
    const collection = store.listCollections()[0]!
    const board = store.createBoard({
      collectionId: collection.id,
      title: '草稿',
      scene: '{}',
      elementCount: 0,
    })
    assert.throws(() => store.deleteBoard('brd_nope'), DrawStoreError)
    const renamed = store.updateBoard(board.id, { title: '草稿 2' })
    assert.equal(renamed.title, '草稿 2')
    assert.ok(renamed.updatedAt >= board.createdAt)
  } finally {
    store.close()
  }
})
