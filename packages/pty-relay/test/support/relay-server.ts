import { createServer, type Server } from 'node:http'
import type { ResourceEngine } from '@ursi/resource-engine'
import { createPtyRelay, type PtyRelayHeartbeatOptions, type PtyRelayHooks } from '../../src/index.ts'

const TERMINAL_PATH = /^\/terminal\/([^/]+)$/

export async function startRelayServer<TData>(
  engine: ResourceEngine,
  hooks: PtyRelayHooks<TData>,
  heartbeat?: PtyRelayHeartbeatOptions | false,
): Promise<{ server: Server; port: number }> {
  const server = createServer()
  server.on('upgrade', createPtyRelay<TData>(TERMINAL_PATH, { engine: () => engine, hooks, heartbeat }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('relay test server did not bind to a TCP port')
  return { server, port: address.port }
}

export async function stopRelayServer(server: Server): Promise<void> {
  server.closeAllConnections()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}
