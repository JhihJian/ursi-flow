import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { EntityRelation } from '@ursi/entity'
import type { RouterPresetRule, RouterStateSnapshot, RouterTicket } from './types.ts'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export const HOST = process.env.ROUTER_WEB_HOST ?? '0.0.0.0'
export const PORT = Number(process.env.ROUTER_WEB_PORT ?? process.env.PORT ?? '8099')

const URSI_HOME =
  process.env.URSI_HOME ?? process.env.URSI_DATA_DIR ?? path.join(os.homedir(), '.ursi')

export const DEFAULT_STATE_DIR =
  process.env.ROUTER_WEB_STATE ?? path.join(URSI_HOME, 'router-web')
export const STATIC_DIR =
  process.env.ROUTER_WEB_STATIC_DIR ?? path.resolve(MODULE_DIR, '../../web/dist')

export const DEFAULT_PRESET_RULES: RouterPresetRule[] = [
  {
    id: 'rule-default',
    name: '通用执行路由',
    description: '默认路由规则，使用标准执行器处理常规研发与排查任务',
    matchKeywords: ['dev', 'fix', '实现', '修复', '重构'],
    executorId: 'default',
    defaultOptions: {},
  },
  {
    id: 'rule-strict',
    name: '高慎审阅路由',
    description: '涉及配置变更、数据库或线上操作的任务，建议在 Plan 阶段重点把关',
    matchKeywords: ['prod', 'db', 'config', '网关', '配置', '迁移'],
    executorId: 'default',
    defaultOptions: { mode: 'strict' },
  },
]

export class RouterStoreError extends Error {
  status: number
  code: string

  constructor(status: number, code: string, message: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export interface RouterStateStore {
  stateFile: string
  getSnapshot(): RouterStateSnapshot
  listTickets(): RouterTicket[]
  getTicket(id: string): RouterTicket | null
  upsertTicket(ticket: RouterTicket): RouterTicket
  patchTicket(id: string, partial: Partial<RouterTicket>): RouterTicket
  deleteTicket(id: string): boolean
  listRules(): RouterPresetRule[]
  saveRules(rules: RouterPresetRule[]): RouterPresetRule[]
  listRelations(): EntityRelation[]
  addRelation(relation: EntityRelation): EntityRelation
}

export function createRouterStateStore(opts?: {
  stateDir?: string
  initialRules?: RouterPresetRule[]
}): RouterStateStore {
  const stateDir = opts?.stateDir ?? DEFAULT_STATE_DIR
  const stateFile = path.join(stateDir, 'tickets.json')
  const fallbackRules = opts?.initialRules ?? DEFAULT_PRESET_RULES

  let cache: RouterStateSnapshot | null = null

  function load(): RouterStateSnapshot {
    if (cache) return cache
    if (existsSync(stateFile)) {
      try {
        const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<RouterStateSnapshot>
        const tickets = Array.isArray(raw.tickets) ? raw.tickets : []
        const rules =
          Array.isArray(raw.rules) && raw.rules.length > 0 ? raw.rules : [...fallbackRules]
        cache = { tickets, rules }
        return cache
      } catch {
        // 文件损坏时使用默认空工单与默认规则
      }
    }
    cache = {
      tickets: [],
      rules: [...fallbackRules],
    }
    return cache
  }

  function persist(next: RouterStateSnapshot): void {
    cache = next
    mkdirSync(stateDir, { recursive: true })
    const tmp = `${stateFile}.tmp.${process.pid}.${Date.now()}`
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(tmp, stateFile)
  }

  return {
    stateFile,
    getSnapshot() {
      const snap = load()
      return {
        tickets: [...snap.tickets],
        rules: [...snap.rules],
      }
    },
    listTickets() {
      return [...load().tickets]
    },
    getTicket(id: string) {
      return load().tickets.find((t) => t.id === id) ?? null
    },
    upsertTicket(ticket: RouterTicket) {
      const snap = load()
      const idx = snap.tickets.findIndex((t) => t.id === ticket.id)
      const now = new Date().toISOString()
      const normalized: RouterTicket = {
        ...ticket,
        updatedAt: ticket.updatedAt || now,
        createdAt: ticket.createdAt || now,
      }
      const nextTickets =
        idx >= 0
          ? snap.tickets.map((t, i) => (i === idx ? normalized : t))
          : [normalized, ...snap.tickets]
      persist({ ...snap, tickets: nextTickets })
      return normalized
    },
    patchTicket(id: string, partial: Partial<RouterTicket>) {
      const snap = load()
      const existing = snap.tickets.find((t) => t.id === id)
      if (!existing) {
        throw new RouterStoreError(404, 'not_found', `未找到工单: ${id}`)
      }
      const updated: RouterTicket = {
        ...existing,
        ...partial,
        id: existing.id,
        updatedAt: new Date().toISOString(),
      }
      const nextTickets = snap.tickets.map((t) => (t.id === id ? updated : t))
      persist({ ...snap, tickets: nextTickets })
      return updated
    },
    deleteTicket(id: string) {
      const snap = load()
      const exists = snap.tickets.some((t) => t.id === id)
      if (!exists) return false
      persist({
        ...snap,
        tickets: snap.tickets.filter((t) => t.id !== id),
      })
      return true
    },
    listRules() {
      return [...load().rules]
    },
    saveRules(rules: RouterPresetRule[]) {
      const snap = load()
      persist({ ...snap, rules: [...rules] })
      return [...rules]
    },
    listRelations() {
      return [...(load().relations ?? [])]
    },
    addRelation(relation: EntityRelation) {
      const snap = load()
      const existing = snap.relations ?? []
      const dup = existing.some(
        (r) => r.from === relation.from && r.to === relation.to && r.verb === relation.verb,
      )
      if (dup) return relation
      persist({ ...snap, relations: [relation, ...existing] })
      return relation
    },
  }
}
