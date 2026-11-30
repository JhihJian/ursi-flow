import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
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
    id: 'rule-code-architect',
    name: '代码架构与特性实现 (Agy Executor)',
    description: '适用于前端/后端模块开发、重构与单测闭环，默认走 Antigravity 无头执行器',
    matchKeywords: ['dev', 'code', 'web', 'typescript', 'react', '重构', '实现', '修复'],
    target: 'agy',
    agentName: 'code-executor',
    model: '',
    effort: 'medium',
    defaultCwd: '/data/dev/ursi-flow',
    autoDispatchAllowed: true,
  },
  {
    id: 'rule-netops-guardian',
    name: '网关与远程设备运维 (Pi / Agy 严审模式)',
    description: '涉及远程 ssh:// 设备、dae 网关或数据库变更，强制停在 awaiting_mandate 事前把关',
    matchKeywords: ['nm105', 'dae', 'ssh://', 'netops', '网关', '运维', 'db', 'sqlite'],
    target: 'agy',
    agentName: 'netops-operator',
    model: '',
    effort: 'high',
    defaultCwd: '/data/dev/ursi-flow',
    autoDispatchAllowed: false,
  },
  {
    id: 'rule-pi-fast',
    name: 'Pi 快速脚本与巡检执行器',
    description: '轻量巡检、日志排查或确定性命令脚本，转交 Pi subagent 执行',
    matchKeywords: ['pi', '巡检', 'check', 'log', '排查'],
    target: 'pi',
    agentName: 'inspector',
    model: '',
    effort: 'low',
    defaultCwd: '/data/dev/ursi-flow',
    autoDispatchAllowed: true,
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
        throw new RouterStoreError(404, 'not_found', `未找到路由工单: ${id}`)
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
  }
}
