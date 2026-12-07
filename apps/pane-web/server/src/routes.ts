import type { IncomingMessage, ServerResponse } from 'node:http'
import { sendError, sendJson } from '@ursi/http-server'
import { PaneError } from './config.ts'
import { defaultPaneConfigRegistry } from './config-registry.ts'
import { isTmuxAvailable } from './pty-bridge.ts'
import { listRegisteredDevices } from './remote.ts'
import {
  getPaneCursor,
  getPaneSession,
  getRemoteStats,
  killPaneSession,
  listPaneSessions,
  onPaneCollectionChange,
  scanScopeOnce,
  syncAllRemoteDevices,
} from './session-hub.ts'

const sseClients = new Set<ServerResponse>()

export function closeAllSseClients(): void {
  for (const res of sseClients) {
    try {
      res.end()
    } catch {
      // ignore
    }
  }
  sseClients.clear()
}

export async function handleApiRequest(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
): Promise<boolean> {
  const method = (req.method || 'GET').toUpperCase()
  try {
    if (method === 'GET' && pathname === '/api/health') {
      sendJson(res, 200, {
        ok: true,
        tmuxAvailable: await isTmuxAvailable(),
        remoteDevices: getRemoteStats(),
      })
      return true
    }

    if (method === 'GET' && pathname === '/api/devices') {
      sendJson(res, 200, { devices: await listRegisteredDevices() })
      return true
    }

    if (method === 'GET' && pathname === '/api/pane-configs') {
      sendJson(res, 200, { configs: defaultPaneConfigRegistry.listSummaries() })
      return true
    }

    if (method === 'GET' && pathname === '/api/panes') {
      await scanScopeOnce(null, 'file:///')
      sendJson(res, 200, {
        ...getPaneCursor(),
        panes: listPaneSessions(),
      })
      return true
    }

    if (method === 'POST' && pathname === '/api/panes/sync') {
      await Promise.all([scanScopeOnce(null, 'file:///'), syncAllRemoteDevices()])
      sendJson(res, 200, { ok: true, panes: listPaneSessions() })
      return true
    }

    if (method === 'GET' && pathname === '/api/panes/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      res.flushHeaders()
      sseClients.add(res)
      const sendFrame = (payload: unknown) => {
        try {
          res.write(`data: ${JSON.stringify(payload)}\n\n`)
        } catch {
          // ignore
        }
      }
      const cursor = getPaneCursor()
      sendFrame({
        type: 'snapshot',
        epoch: cursor.epoch,
        revision: cursor.revision,
        panes: listPaneSessions(),
      })
      const unsub = onPaneCollectionChange((change) => {
        sendFrame({
          type: 'delta',
          revision: change.revision,
          upserted: change.upserted,
          removed: change.removed,
        })
      })
      const heartbeat = setInterval(() => {
        try {
          res.write(': ping\n\n')
        } catch {
          // ignore
        }
      }, 20_000)
      heartbeat.unref?.()
      req.on('close', () => {
        clearInterval(heartbeat)
        unsub()
        sseClients.delete(res)
      })
      return true
    }

    const deleteMatch = pathname.match(/^\/api\/panes\/([^/]+)$/)
    if (method === 'DELETE' && deleteMatch) {
      const id = decodeURIComponent(deleteMatch[1])
      const url = new URL(req.url ?? '/', 'http://localhost')
      const configId = url.searchParams.get('config')
      const locationUri = url.searchParams.get('cwd')
      const existing = getPaneSession(id)
      const killed = await killPaneSession(id, configId, locationUri)
      sendJson(res, 200, { id, killed, existed: Boolean(existing) })
      return true
    }

    return false
  } catch (err) {
    if (err instanceof PaneError) {
      sendError(res, err.status, err.code, err.message)
      return true
    }
    sendError(res, 500, 'internal', err instanceof Error ? err.message : String(err))
    return true
  }
}
