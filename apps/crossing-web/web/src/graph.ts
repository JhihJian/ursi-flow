import {
  tryParseEntityUri,
  type EntityCard,
  type EntityListFilter,
  type EntityMeta,
  type EntityProvider,
  type EntityRelation,
  type EntityUri,
} from '@ursi/entity'

export interface AggregatedObjectsResult {
  cards: EntityCard[]
  metas: EntityMeta[]
  errors: Array<{ app: string; message: string }>
}

export interface NeighborhoodResult {
  center: EntityCard
  cardsByUri: Map<EntityUri, EntityCard>
  relations: EntityRelation[]
  upstream: Array<{ relation: EntityRelation; card: EntityCard }>
  items: Array<{ relation: EntityRelation; card: EntityCard }>
  downstream: Array<{ relation: EntityRelation; card: EntityCard }>
  errors: Array<{ app: string; message: string }>
}

export function makePlaceholderCard(uri: EntityUri): EntityCard {
  const parsed = tryParseEntityUri(uri)
  const now = new Date(0).toISOString()
  if (!parsed) {
    return {
      uri,
      app: 'unknown',
      entityType: 'item',
      kind: 'unknown',
      title: uri,
      badges: [{ label: '离线/未知', tone: 'muted' }],
      createdAt: now,
      updatedAt: now,
    }
  }
  if (parsed.entityType === 'object') {
    return {
      uri,
      app: parsed.app,
      entityType: 'object',
      kind: parsed.kind,
      status: 'pending',
      title: `${parsed.kind} #${parsed.localId}`,
      badges: [{ label: '离线/占位', tone: 'muted' }],
      createdAt: now,
      updatedAt: now,
    }
  }
  return {
    uri,
    app: parsed.app,
    entityType: 'item',
    kind: parsed.kind,
    title: `${parsed.kind} #${parsed.localId}`,
    badges: [{ label: '离线/占位', tone: 'muted' }],
    createdAt: now,
    updatedAt: now,
  }
}

export async function aggregateObjects(
  providers: Record<string, EntityProvider>,
  filter?: EntityListFilter & { app?: string },
): Promise<AggregatedObjectsResult> {
  const entries = Object.entries(providers).filter(
    ([app]) => !filter?.app || filter.app === 'all' || app === filter.app,
  )

  const metas: EntityMeta[] = []
  const cards: EntityCard[] = []
  const errors: Array<{ app: string; message: string }> = []

  const results = await Promise.allSettled(
    entries.map(async ([app, provider]) => {
      const [meta, list] = await Promise.all([
        provider.meta(),
        provider.listObjects({
          status: filter?.status,
          kind: filter?.kind,
          locationUri: filter?.locationUri,
          query: filter?.query,
          limit: filter?.limit,
        }),
      ])
      return { app, meta, list }
    }),
  )

  for (let i = 0; i < results.length; i++) {
    const res = results[i]!
    const app = entries[i]![0]
    if (res.status === 'fulfilled') {
      metas.push(res.value.meta)
      cards.push(...res.value.list)
    } else {
      const reason = res.reason
      errors.push({
        app,
        message: reason instanceof Error ? reason.message : String(reason),
      })
    }
  }

  cards.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  return { cards, metas, errors }
}

function dedupeRelations(relations: EntityRelation[]): EntityRelation[] {
  const seen = new Set<string>()
  const out: EntityRelation[] = []
  for (const rel of relations) {
    const key = `${rel.from}|${rel.verb}|${rel.to}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(rel)
  }
  return out
}

export async function resolveNeighborhood(
  providers: Record<string, EntityProvider>,
  rootUri: EntityUri,
): Promise<NeighborhoodResult> {
  const cardsByUri = new Map<EntityUri, EntityCard>()
  const allRelations: EntityRelation[] = []
  const errors: Array<{ app: string; message: string }> = []

  // 第一轮：向所有 provider 查询与 rootUri 相关的卡片与边（包含入边与出边）
  const entries = Object.entries(providers)
  const firstRound = await Promise.allSettled(
    entries.map(async ([app, provider]) => ({
      app,
      res: await provider.resolve([rootUri]),
    })),
  )

  for (let i = 0; i < firstRound.length; i++) {
    const item = firstRound[i]!
    const app = entries[i]![0]
    if (item.status === 'fulfilled') {
      for (const card of item.value.res.cards) cardsByUri.set(card.uri, card)
      allRelations.push(...item.value.res.relations)
    } else {
      errors.push({
        app,
        message: item.reason instanceof Error ? item.reason.message : String(item.reason),
      })
    }
  }

  // 第二轮：按 app 分组解析所有邻居实体卡片
  const relations = dedupeRelations(allRelations)
  const neighborByApp = new Map<string, Set<EntityUri>>()
  for (const rel of relations) {
    for (const uri of [rel.from, rel.to]) {
      if (cardsByUri.has(uri)) continue
      const parsed = tryParseEntityUri(uri)
      if (!parsed) continue
      let set = neighborByApp.get(parsed.app)
      if (!set) {
        set = new Set<EntityUri>()
        neighborByApp.set(parsed.app, set)
      }
      set.add(uri)
    }
  }

  const secondRound = await Promise.allSettled(
    Array.from(neighborByApp.entries()).map(async ([app, uris]) => {
      const provider = providers[app]
      if (!provider) return { app, cards: [] as EntityCard[], relations: [] as EntityRelation[] }
      const res = await provider.resolve(Array.from(uris))
      return { app, cards: res.cards, relations: res.relations }
    }),
  )

  for (const item of secondRound) {
    if (item.status === 'fulfilled') {
      for (const card of item.value.cards) cardsByUri.set(card.uri, card)
      allRelations.push(...item.value.relations)
    }
  }

  const finalRelations = dedupeRelations(allRelations)
  const getCard = (uri: EntityUri): EntityCard => {
    let card = cardsByUri.get(uri)
    if (!card) {
      card = makePlaceholderCard(uri)
      cardsByUri.set(uri, card)
    }
    return card
  }

  const center = getCard(rootUri)
  const upstream: Array<{ relation: EntityRelation; card: EntityCard }> = []
  const items: Array<{ relation: EntityRelation; card: EntityCard }> = []
  const downstream: Array<{ relation: EntityRelation; card: EntityCard }> = []

  for (const rel of finalRelations) {
    if (rel.to === rootUri && rel.from !== rootUri) {
      upstream.push({ relation: rel, card: getCard(rel.from) })
    } else if (rel.from === rootUri && rel.to !== rootUri) {
      const target = getCard(rel.to)
      if (target.entityType === 'item') {
        items.push({ relation: rel, card: target })
      } else {
        downstream.push({ relation: rel, card: target })
      }
    }
  }

  return {
    center,
    cardsByUri,
    relations: finalRelations,
    upstream,
    items,
    downstream,
    errors,
  }
}
