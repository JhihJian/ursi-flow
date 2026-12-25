#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { createDrawClient, DEFAULT_DRAW_URL, resolveBaseUrl } from './client.mjs'
import { normalizeAndValidateScene } from './scene.mjs'

const HELP = `draw - draw-web 命令行工具（集合/画布 CRUD 与 Excalidraw JSON 校验）

用法:
  draw [--url <url>] [--json] <命令> [参数...]

环境变量:
  DRAW_WEB_URL   服务端地址，默认 ${DEFAULT_DRAW_URL}

命令:
  health
  collections list
  collections create <name> [--desc <text>]
  collections update <id> [--name <name>] [--desc <text>]
  collections delete <id> [--cascade]

  boards list [--collection <id>]
  boards show <id>
  boards create --collection <id> --title <title> [--scene <file|->] [--dry-run]
  boards update <id> [--title <title>] [--collection <id>] [--scene <file|->] [--dry-run]
  boards delete <id>

  validate <file|-> [--emit]
`

function readInput(source) {
  if (source === '-') return readFileSync(0, 'utf8')
  return readFileSync(source, 'utf8')
}

function parseArgs(argv) {
  const flags = {}
  const pos = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--json' || arg === '--cascade' || arg === '--dry-run' || arg === '--emit' || arg === '--help' || arg === '-h') {
      flags[arg.replace(/^--?/, '')] = true
    } else if (arg.startsWith('--')) {
      const key = arg.slice(2)
      const val = argv[i + 1]
      if (val === undefined) throw new Error(`参数 --${key} 缺少值`)
      flags[key] = val
      i += 1
    } else {
      pos.push(arg)
    }
  }
  return { flags, pos }
}

function printOut(data, asJson) {
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
    return
  }
  if (Array.isArray(data)) {
    if (data.length === 0) {
      process.stdout.write('(空)\n')
      return
    }
    for (const item of data) {
      if ('boardCount' in item) {
        process.stdout.write(`${item.id}\t${item.name}\t(${item.boardCount} 画布)\n`)
      } else {
        process.stdout.write(`${item.id}\t${item.title}\t[${item.collectionId}]\t${item.elementCount} 元素\n`)
      }
    }
    return
  }
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`)
}

function validateSceneSource(scenePath) {
  const raw = readInput(scenePath)
  const result = normalizeAndValidateScene(raw)
  for (const warn of result.warnings) {
    process.stderr.write(`[WARN] ${warn}\n`)
  }
  if (result.errors.length > 0) {
    for (const err of result.errors) {
      process.stderr.write(`[ERROR] ${err}\n`)
    }
    return null
  }
  return result
}

async function main() {
  const { flags, pos } = parseArgs(process.argv.slice(2))
  if (flags.help || flags.h || pos.length === 0) {
    process.stdout.write(HELP)
    return 0
  }

  const [resource, action, ...rest] = pos
  const asJson = Boolean(flags.json)

  if (resource === 'validate') {
    const target = action ?? '-'
    const result = validateSceneSource(target)
    if (!result) return 1
    if (flags.emit) {
      process.stdout.write(`${result.sceneText}\n`)
    } else {
      printOut({ ok: true, elementCount: result.elementCount, warnings: result.warnings }, asJson)
    }
    return 0
  }

  const baseUrl = await resolveBaseUrl(flags.url ?? DEFAULT_DRAW_URL)
  const client = createDrawClient(baseUrl)

  if (resource === 'health') {
    printOut(await client.health(), asJson)
    return 0
  }

  if (resource === 'collections') {
    if (action === 'list') {
      printOut(await client.listCollections(), asJson)
      return 0
    }
    if (action === 'create') {
      const name = rest[0] ?? flags.name
      if (!name) throw new Error('collections create 需要集合名称')
      printOut(await client.createCollection(name, flags.desc ?? ''), asJson)
      return 0
    }
    if (action === 'update') {
      const id = rest[0]
      if (!id) throw new Error('collections update 需要集合 id')
      printOut(
        await client.updateCollection(id, {
          ...(flags.name !== undefined ? { name: flags.name } : {}),
          ...(flags.desc !== undefined ? { description: flags.desc } : {}),
        }),
        asJson,
      )
      return 0
    }
    if (action === 'delete') {
      const id = rest[0]
      if (!id) throw new Error('collections delete 需要集合 id')
      printOut(await client.deleteCollection(id, Boolean(flags.cascade)), asJson)
      return 0
    }
  }

  if (resource === 'boards') {
    if (action === 'list') {
      printOut(await client.listBoards(flags.collection), asJson)
      return 0
    }
    if (action === 'show') {
      const id = rest[0]
      if (!id) throw new Error('boards show 需要画布 id')
      printOut(await client.getBoard(id), asJson)
      return 0
    }
    if (action === 'create') {
      const collectionId = flags.collection
      const title = flags.title
      if (!collectionId || !title) {
        throw new Error('boards create 需要 --collection <id> 和 --title <title>')
      }
      let scene = '{}'
      let elementCount = 0
      if (flags.scene) {
        const res = validateSceneSource(flags.scene)
        if (!res) return 1
        scene = res.sceneText
        elementCount = res.elementCount
      }
      if (flags['dry-run']) {
        printOut({ dryRun: true, collectionId, title, elementCount }, asJson)
        return 0
      }
      printOut(await client.createBoard({ collectionId, title, scene, elementCount }), asJson)
      return 0
    }
    if (action === 'update') {
      const id = rest[0]
      if (!id) throw new Error('boards update 需要画布 id')
      const patch = {
        ...(flags.title !== undefined ? { title: flags.title } : {}),
        ...(flags.collection !== undefined ? { collectionId: flags.collection } : {}),
      }
      if (flags.scene) {
        const res = validateSceneSource(flags.scene)
        if (!res) return 1
        patch.scene = res.sceneText
        patch.elementCount = res.elementCount
      }
      if (flags['dry-run']) {
        printOut({ dryRun: true, id, ...patch, sceneLength: patch.scene?.length }, asJson)
        return 0
      }
      printOut(await client.updateBoard(id, patch), asJson)
      return 0
    }
    if (action === 'delete') {
      const id = rest[0]
      if (!id) throw new Error('boards delete 需要画布 id')
      printOut(await client.deleteBoard(id), asJson)
      return 0
    }
  }

  throw new Error(`未知命令：${pos.join(' ')}`)
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    process.stderr.write(`错误：${error.message}\n`)
    process.exit(2)
  })
