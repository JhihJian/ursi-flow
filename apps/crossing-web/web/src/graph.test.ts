import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { EntityCard, EntityProvider, EntityRelation, EntityUri } from '@ursi/entity'
import { aggregateObjects, resolveNeighborhood } from './graph.ts'

function makeMockProvider(
  app: string,
  cards: EntityCard[],
  relations: EntityRelation[],
): EntityProvider {
  return {
    meta: async () => ({
      app,
      title: app.toUpperCase(),
      primaryObjectKind: 'item',
      objectKinds: [{ kind: 'task', label: 'Task' }],
      itemKinds: [],
    }),
    listObjects: async (filter) =>
      cards.filter((c) => {
        if (c.entityType !== 'object') return false
        if (filter?.status) {
          const allowed = Array.isArray(filter.status) ? filter.status : [filter.status]
          if (!allowed.includes(c.status)) return false
        }
        if (filter?.query && !c.title.toLowerCase().includes(filter.query.toLowerCase())) {
          return false
        }
        return true
      }),
    resolve: async (uris) => {
      const set = new Set(uris)
      return {
        cards: cards.filter((c) => set.has(c.uri)),
        relations: relations.filter((r) => set.has(r.from) || set.has(r.to)),
        missing: uris.filter((u) => !cards.some((c) => c.uri === u)),
      }
    },
  }
}

describe('crossing-web graph aggregation', () => {
  const todoUri: EntityUri = 'entity://todo/object/task/42'
  const ticketUri: EntityUri = 'entity://router/object/ticket/tkt_9'
  const kbUri: EntityUri = 'entity://kb/item/query/kbq_1'

  const todoCard: EntityCard = {
    uri: todoUri,
    app: 'todo',
    entityType: 'object',
    kind: 'task',
    status: 'in_progress',
    title: 'Fix auth flow',
    createdAt: '2026-12-01T10:00:00Z',
    updatedAt: '2026-12-01T11:00:00Z',
  }
  const ticketCard: EntityCard = {
    uri: ticketUri,
    app: 'router',
    entityType: 'object',
    kind: 'ticket',
    status: 'in_progress',
    title: 'Review auth fix',
    createdAt: '2026-12-01T10:05:00Z',
    updatedAt: '2026-12-01T11:05:00Z',
  }
  const kbCard: EntityCard = {
    uri: kbUri,
    app: 'kb',
    entityType: 'item',
    kind: 'query',
    title: 'Query: auth',
    excerpt: { format: 'text', content: '3 snippets matched' },
    createdAt: '2026-12-01T10:06:00Z',
    updatedAt: '2026-12-01T10:06:00Z',
  }

  const providers: Record<string, EntityProvider> = {
    todo: makeMockProvider('todo', [todoCard], [
      { from: todoUri, to: ticketUri, verb: 'submit', createdAt: '2026-12-01T10:05:00Z' },
    ]),
    router: makeMockProvider('router', [ticketCard], [
      { from: ticketUri, to: kbUri, verb: 'query', createdAt: '2026-12-01T10:06:00Z' },
    ]),
    kb: makeMockProvider('kb', [kbCard], []),
  }

  it('aggregates objects across providers even if one fails', async () => {
    const failing: EntityProvider = {
      meta: async () => {
        throw new Error('offline')
      },
      listObjects: async () => {
        throw new Error('offline')
      },
      resolve: async () => ({ cards: [], relations: [], missing: [] }),
    }
    const res = await aggregateObjects({ ...providers, flow: failing })
    assert.equal(res.cards.length, 2)
    assert.equal(res.errors.length, 1)
    assert.equal(res.errors[0]!.app, 'flow')
  })

  it('resolves upstream object, attached item, and downstream object', async () => {
    const hood = await resolveNeighborhood(providers, ticketUri)
    assert.equal(hood.center.uri, ticketUri)
    assert.equal(hood.upstream.length, 1)
    assert.equal(hood.upstream[0]!.card.uri, todoUri)
    assert.equal(hood.upstream[0]!.relation.verb, 'submit')
    assert.equal(hood.items.length, 1)
    assert.equal(hood.items[0]!.card.uri, kbUri)
    assert.equal(hood.downstream.length, 0)
  })

  it('synthesizes placeholder card when target provider is missing', async () => {
    const partial = { todo: providers.todo! }
    const hood = await resolveNeighborhood(partial, todoUri)
    assert.equal(hood.downstream.length, 1)
    assert.equal(hood.downstream[0]!.card.uri, ticketUri)
    assert.equal(hood.downstream[0]!.card.badges?.[0]?.label, '离线/占位')
  })
})
