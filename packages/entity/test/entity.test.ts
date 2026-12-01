import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'node:test'
import {
  EntityError,
  buildEntityUri,
  invokeItemAction,
  invokeObjectAction,
  isEntityUri,
  parseEntityUri,
  tryParseEntityUri,
  type EntityRelation,
} from '../src/index.ts'

const vectors = JSON.parse(readFileSync(new URL('../vectors.json', import.meta.url), 'utf8')) as {
  parse: Array<{
    input: string
    uri: string
    app: string
    entityType: 'object' | 'item'
    kind: string
    localId: string
  }>
  build: Array<{
    app: string
    entityType: 'object' | 'item'
    kind: string
    localId: string
    uri: string
  }>
  reject: Array<{ input: string; code: string }>
}

describe('@ursi/entity URI', () => {
  it('parses all vectors', () => {
    for (const v of vectors.parse) {
      const parsed = parseEntityUri(v.input)
      assert.equal(parsed.uri, v.uri)
      assert.equal(parsed.app, v.app)
      assert.equal(parsed.entityType, v.entityType)
      assert.equal(parsed.kind, v.kind)
      assert.equal(parsed.localId, v.localId)
      assert.equal(isEntityUri(v.uri), true)
    }
  })

  it('builds all vectors', () => {
    for (const v of vectors.build) {
      assert.equal(
        buildEntityUri({
          app: v.app,
          entityType: v.entityType,
          kind: v.kind,
          localId: v.localId,
        }),
        v.uri,
      )
    }
  })

  it('rejects invalid URIs with expected error codes', () => {
    for (const v of vectors.reject) {
      assert.throws(
        () => parseEntityUri(v.input),
        (err: unknown) => err instanceof EntityError && err.code === v.code,
      )
      assert.equal(tryParseEntityUri(v.input), null)
      assert.equal(isEntityUri(v.input), false)
    }
  })
})

describe('@ursi/entity action wrappers', () => {
  it('invokeItemAction validates caller and persists relation', async () => {
    const saved: EntityRelation[] = []
    const receipt = await invokeItemAction({
      action: async (input) => {
        assert.equal(input.caller, 'entity://router/object/ticket/tkt_1')
        return {
          entity: 'entity://kb/item/query/kbq_1',
          entityType: 'item',
          data: { count: 3 },
        }
      },
      input: { caller: 'entity://router/object/ticket/tkt_1', q: 'auth' },
      verb: 'query',
      saveRelation: (rel) => {
        saved.push(rel)
      },
    })

    assert.equal(receipt.entity, 'entity://kb/item/query/kbq_1')
    assert.deepEqual(receipt.data, { count: 3 })
    assert.equal(saved.length, 1)
    assert.equal(saved[0]!.from, 'entity://router/object/ticket/tkt_1')
    assert.equal(saved[0]!.to, 'entity://kb/item/query/kbq_1')
    assert.equal(saved[0]!.verb, 'query')
  })

  it('invokeObjectAction validates caller and persists relation', async () => {
    const saved: EntityRelation[] = []
    const receipt = await invokeObjectAction({
      action: async () => ({
        entity: 'entity://router/object/ticket/tkt_2',
        entityType: 'object',
      }),
      input: { caller: 'entity://todo/object/task/42', title: 'Review' },
      verb: 'submit',
      saveRelation: (rel) => {
        saved.push(rel)
      },
    })

    assert.equal(receipt.entity, 'entity://router/object/ticket/tkt_2')
    assert.equal(saved.length, 1)
    assert.equal(saved[0]!.from, 'entity://todo/object/task/42')
    assert.equal(saved[0]!.to, 'entity://router/object/ticket/tkt_2')
    assert.equal(saved[0]!.verb, 'submit')
  })

  it('rejects mismatched receipt entityType', async () => {
    await assert.rejects(
      () =>
        invokeItemAction({
          action: async () => ({
            entity: 'entity://router/object/ticket/tkt_2',
            entityType: 'object' as unknown as 'item',
            data: null,
          }),
          input: { caller: 'entity://todo/object/task/42' },
          verb: 'query',
          saveRelation: () => {},
        }),
      (err: unknown) => err instanceof EntityError && err.code === 'invalid_entity_type',
    )
  })
})
