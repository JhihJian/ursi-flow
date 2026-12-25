import type { FilesHostBindings } from '@ursi/workspace-shell'
import type { CreateDirFn, ListDirFn } from '@ursi/directory-picker'

export interface KbIssue {
  level: 'error' | 'warn' | string
  code: string
  target?: string | null
  message: string
  hint?: string | null
}

export interface IssueCounts {
  error: number
  warn: number
}

export interface ConfigResponse {
  locationUri: string
  initialized: boolean
  headSha?: string | null
}

export interface HealthResponse extends ConfigResponse {
  ok: boolean
}

export interface CardSummary {
  id: string
  root: number
  stem: string
  title: string
  cues: string[]
  refs: string[]
  created: string
  supersededBy?: string | null
}

export interface CardsListResponse {
  locationUri: string
  initialized: boolean
  headSha?: string | null
  cards: CardSummary[]
  issueCounts: IssueCounts
}

export interface CardEntity {
  id: string
  title: string
  body: string
  cues: string[]
  refs: string[]
  created: string
  supersededBy?: string | null
  aliases?: string[]
}

export interface CardRefPreview {
  id: string
  title: string
  supersededBy?: string | null
}

export interface CardLinks {
  refs: CardRefPreview[]
  mentions: CardRefPreview[]
  citedBy: CardRefPreview[]
  supersededBy?: string | CardRefPreview | null
  supersedes: CardRefPreview[]
}

export interface CardDetailResponse {
  headSha?: string | null
  card: CardEntity
  raw?: string
  congeners: CardRefPreview[]
  adjacents: CardRefPreview[]
  links: CardLinks
  issues: KbIssue[]
  facets?: Record<string, unknown>
}

export interface SearchHit {
  card: CardEntity
  score: number
  snippet: string
  congeners: CardRefPreview[]
  adjacents: CardRefPreview[]
  links: CardLinks
  facets?: Record<string, unknown>
}

export interface SearchResponse {
  headSha?: string | null
  query: string
  hits: SearchHit[]
}

export interface CheckResponse {
  headSha?: string | null
  issues: KbIssue[]
}

export interface ImplicitRelation {
  kind: 'adjacent' | 'congener'
  target: string
}

export interface NewCardDraft {
  title: string
  cues?: string[]
  refs?: string[]
  body: string
  created?: string
  aliases?: string[]
}

export interface CommitCreateCardOp {
  op: 'create_card'
  tempId?: string
  relation?: ImplicitRelation | null
  card: NewCardDraft
}

export interface CommitRequest {
  baseSha?: string | null
  author: string
  rationale: string
  idempotencyKey?: string
  dryRun?: boolean
  ops: CommitCreateCardOp[]
}

export interface CommitResponse {
  status: string
  dryRun: boolean
  headSha?: string | null
  assignedIds: Record<string, string>
  issues: KbIssue[]
}

export interface KbAgentDispatchOptions {
  target?: 'pi' | 'agy'
  instruct: string
  cwd?: string
  wait?: boolean
}

export interface KbAgentDispatchResult {
  target: string
  sessionId?: string | null
  answer?: string | null
}

export interface KbModuleHost {
  listDir?: ListDirFn
  createDir?: CreateDirFn
  openInFiles?: FilesHostBindings['openInFiles']
  dispatchAgent?: (opts: KbAgentDispatchOptions) => Promise<KbAgentDispatchResult>
}

export interface KbModuleOptions {
  apiBaseUrl?: string
  storageKey?: string
  host?: KbModuleHost
}

export interface KbCommands {
  search: (opts: { query: string; limit?: number }) => Promise<SearchResponse>
  getCard: (id: string) => Promise<CardDetailResponse>
}
