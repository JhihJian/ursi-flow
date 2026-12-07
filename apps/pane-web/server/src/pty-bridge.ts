import { createPtyRelay } from '@ursi/pty-relay'
import { buildPtyEnv, buildTmuxLaunch, isTmuxAvailable as checkTmuxAvailable } from '@ursi/tmux-session'
import { PaneError } from './config.ts'
import { defaultPaneConfigRegistry, type PaneConfigRegistry } from './config-registry.ts'
import { getResourceEngine } from './remote.ts'
import { getPaneSession, resolvePaneLocation, scanScopeOnce } from './session-hub.ts'

export const TERMINAL_PATH_PATTERN = /^\/api\/panes\/([^/]+)\/terminal$/

export async function isTmuxAvailable(): Promise<boolean> {
  return checkTmuxAvailable(getResourceEngine())
}

export function buildPaneTerminalLaunch(
  params: {
    sessionId: string
    configId?: string | null
    cwd?: string | null
    isNew?: boolean
    options?: Record<string, string>
  },
  registry: PaneConfigRegistry = defaultPaneConfigRegistry,
) {
  const existing = getPaneSession(params.sessionId)
  const configId = params.configId?.trim() || existing?.configId || 'shell'
  const cfg = registry.get(configId)
  if (!cfg) {
    throw new PaneError(`未知的 Pane Config：${configId}`, 404, 'unknown_pane_config')
  }

  const resolved = resolvePaneLocation(params.cwd || existing?.locationUri || existing?.cwd)
  const cmdSpec = cfg.buildCommand({
    sessionId: params.sessionId,
    locationUri: resolved.locationUri,
    cwd: resolved.cwd,
    isNew: Boolean(params.isNew),
    options: params.options ?? {},
  })

  const launch = buildTmuxLaunch({
    prefix: cfg.prefix,
    sessionId: params.sessionId,
    locationUri: resolved.locationUri,
    cwd: resolved.cwd,
    argv: cmdSpec.argv,
    commandEnv: cmdSpec.commandEnv,
    tmuxPane: existing?.tmuxPane ?? null,
    tmuxSession: existing?.tmuxSession ?? null,
  })

  return {
    config: cfg,
    resolved,
    launch,
  }
}

interface PaneRelayData {
  configId: string
  locationUri: string
  device: string | null
  tmuxSession: string
}

export const terminalRelay = createPtyRelay<PaneRelayData>(TERMINAL_PATH_PATTERN, {
  engine: () => getResourceEngine(),
  hooks: {
    launch({ sessionId, url }) {
      const options: Record<string, string> = {}
      for (const [key, value] of url.searchParams.entries()) {
        if (key !== 'config' && key !== 'cwd' && key !== 'new' && value) {
          options[key] = value
        }
      }
      const { config, resolved, launch } = buildPaneTerminalLaunch({
        sessionId,
        configId: url.searchParams.get('config'),
        cwd: url.searchParams.get('cwd'),
        isNew: url.searchParams.get('new') === '1',
        options,
      })
      return {
        locationUri: launch.locationUri,
        command: launch.command,
        env: buildPtyEnv(),
        meta: {
          type: 'meta',
          sessionId,
          configId: config.id,
          tmuxSession: launch.tmuxSession,
          cwd: launch.locationUri,
        },
        data: {
          configId: config.id,
          locationUri: launch.locationUri,
          device: resolved.device,
          tmuxSession: launch.tmuxSession,
        },
      }
    },
    onOpen({ data }) {
      const homeUri = data.device ? `ssh://${data.device}/` : 'file:///'
      void scanScopeOnce(data.device, homeUri)
    },
    onExit({ data }) {
      const homeUri = data.device ? `ssh://${data.device}/` : 'file:///'
      void scanScopeOnce(data.device, homeUri)
    },
    onDetachedExit({ data }) {
      const homeUri = data.device ? `ssh://${data.device}/` : 'file:///'
      void scanScopeOnce(data.device, homeUri)
    },
  },
})
