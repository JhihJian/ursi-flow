import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { HomeError, defaultHomeIfValid, looksLikePiHome, resolveRequestedHome } from '../shared/pi-home.ts'
import { homes, profileRevisionOf, requireHome } from './registry.ts'
import { readSettings, mutateSettings } from './settings-file.ts'
import {
  SETTINGS_BUILTIN_TOOLS, assertBuiltinToolNames, builtinToolsOf,
  isPowerShellToolEnabled, readDefaultTools, resolvedToolsOf, withBuiltinTools, withPowerShell,
} from './tool-settings.ts'
import { listSkills, readSkillContent, toggleSkill } from './skills.ts'
import {
  listAgentProfiles, readAgentProfile, saveAgentProfile, deleteAgentProfile,
  readAgentsSettings, writeAgentsSettings, renderProfile, type AgentProfileFields,
} from './agents.ts'
import { readMcp, mergeMcp, patchMcpServer, type McpExposure } from './mcp-file.ts'
import { readModels, mergeModels, readModelCatalog, mergeModelOverride, realProviderEntry } from './models-auth.ts'
import { readCachedCatalog, refreshCatalog, catalogCwd } from './models-runtime.ts'
import { testProviderModel, discoverProviderModels } from './models-probe.ts'
import { listPackages, applyPackagesMutation } from './plugins.ts'
import { listBuiltinExtensions, installBuiltinExtension, uninstallBuiltinExtension } from './builtin-plugins.ts'
import { route } from '../http/router.ts'
import { ConflictError } from '../shared/rw.ts'

const fail = (msg: string, code = 'invalid_request', status = 400): never => { throw new HomeError(msg, status, code) }
const reqStr = (v: unknown, msg: string, code = 'invalid_request'): string => (typeof v === 'string' && v ? v : fail(msg, code))
const reqRev = (v: unknown): string => (typeof v === 'string' ? v : fail('缺少 revision', 'missing_revision'))
const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)
const reqObj = (v: unknown, msg: string): Record<string, unknown> => (isObj(v) ? v : fail(msg))
const optStr = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined)

// home
route('GET', '/api/homes/defaults', 'none', async () => ({ default: defaultHomeIfValid() }))
route('GET', '/api/homes/check', 'none', async ({ url }) => {
  const real = await resolveRequestedHome(url.searchParams.get('home'))
  return { home: real, valid: looksLikePiHome(real) }
})
route('GET', '/api/homes', 'none', async () => ({ homes: homes.list() }))
route('POST', '/api/homes', 'none', async ({ body }) => {
  const p = await body<{ mode?: unknown; path?: unknown; name?: unknown; from?: unknown; includeAuth?: unknown }>()
  if (p.mode !== 'adopt' && p.mode !== 'init' && p.mode !== 'clone') fail('mode 必须是 adopt / init / clone')
  if (typeof p.path !== 'string') fail('path 必填')
  return {
    home: await homes.add({
      mode: p.mode as 'adopt' | 'init' | 'clone', path: p.path as string,
      name: optStr(p.name), from: optStr(p.from), includeAuth: p.includeAuth === true,
    }),
  }
})
route('PATCH', '/api/homes', 'none', async ({ body }) => {
  const p = await body<{ id?: unknown; name?: unknown; description?: unknown }>()
  return { home: await homes.update(reqStr(p.id, 'id 必填'), { name: optStr(p.name), description: optStr(p.description) }) }
})
route('DELETE', '/api/homes', 'none', async ({ body }) => {
  await homes.remove(reqStr((await body<{ id?: unknown }>()).id, 'id 必填'))
  return { ok: true }
})

// general
const MANAGED_KEYS = [
  'defaultProvider', 'defaultModel', 'enabledModels', 'defaultThinkingLevel',
  'defaultTools', 'codemode', 'packages', 'showCacheMissNotices',
] as const

route('GET', '/api/config/general', 'required', async ({ home }) => {
  const snap = readSettings(home), managed: Record<string, unknown> = {}
  for (const key of MANAGED_KEYS) if (snap.data[key] !== undefined) managed[key] = snap.data[key]
  const defaultTools = readDefaultTools(snap.data)
  return {
    revision: snap.revision, path: snap.path, managed,
    keyCount: Object.keys(snap.data).length,
    unmanagedKeys: Object.keys(snap.data).filter((k) => !(MANAGED_KEYS as readonly string[]).includes(k)),
    builtinTools: builtinToolsOf(defaultTools), builtinToolNames: [...SETTINGS_BUILTIN_TOOLS],
    resolvedTools: resolvedToolsOf(defaultTools), isWindows: process.platform === 'win32',
    powerShellEnabled: isPowerShellToolEnabled(defaultTools),
  }
})

route('PUT', '/api/config/general/tools', 'required', async ({ home, body }) => {
  const p = await body<{ builtinTools?: unknown; revision?: string }>()
  const selected = assertBuiltinToolNames(p.builtinTools)
  return {
    ok: true,
    ...mutateSettings(home, reqRev(p.revision), (s) => {
      const cur = readDefaultTools(s), next = withBuiltinTools(cur, selected)
      if (JSON.stringify(cur ?? null) === JSON.stringify(next ?? null)) return false
      if (next === undefined) delete s.defaultTools; else s.defaultTools = next
      return true
    }),
  }
})

route('PUT', '/api/config/general/shell', 'required', async ({ home, body }) => {
  const p = await body<{ powerShell?: unknown; revision?: string }>()
  if (typeof p.powerShell !== 'boolean') fail('powerShell 必须是布尔值')
  if (process.platform !== 'win32') fail('PowerShell 工具设置只在 Windows 上可用', 'not_windows')
  return {
    ok: true,
    ...mutateSettings(home, reqRev(p.revision), (s) => {
      const cur = readDefaultTools(s), next = withPowerShell(cur, p.powerShell as boolean)
      if (JSON.stringify(cur ?? null) === JSON.stringify(next)) return false
      s.defaultTools = next
      return true
    }),
  }
})

route('PUT', '/api/config/general/key', 'required', async ({ home, body }) => {
  const p = await body<{ key?: string; value?: unknown; revision?: string }>()
  if (typeof p.key !== 'string' || !(MANAGED_KEYS as readonly string[]).includes(p.key)) {
    fail(`只允许写受管 key：${MANAGED_KEYS.join(', ')}`, 'unmanaged_key')
  }
  return {
    ok: true,
    ...mutateSettings(home, reqRev(p.revision), (s) => {
      if (JSON.stringify(s[p.key!]) === JSON.stringify(p.value)) return false
      if (p.value === null) delete s[p.key!]; else s[p.key!] = p.value
      return true
    }),
  }
})

route('PUT', '/api/config/general/model', 'required', async ({ home, body }) => {
  const p = await body<{ provider?: unknown; modelId?: unknown; revision?: unknown }>()
  const rev = reqRev(p.revision), provider = (optStr(p.provider) ?? '').trim(), modelId = (optStr(p.modelId) ?? '').trim()
  if ((provider === '') !== (modelId === '')) fail('provider 与 modelId 必须同时填写或同时清空')
  return {
    ok: true,
    ...mutateSettings(home, rev, (s) => {
      if ((s.defaultProvider ?? null) === (provider || null) && (s.defaultModel ?? null) === (modelId || null)) return false
      if (provider && modelId) { s.defaultProvider = provider; s.defaultModel = modelId }
      else { delete s.defaultProvider; delete s.defaultModel }
      return true
    }),
  }
})

// skills
route('GET', '/api/config/skills', 'required', async ({ home }) => listSkills(home))
route('GET', '/api/config/skills/content', 'required', async ({ home, url }) =>
  readSkillContent(home, reqStr(url.searchParams.get('relDir') ?? '', 'relDir 必填')))
route('POST', '/api/config/skills/toggle', 'required', async ({ home, body }) => {
  const p = await body<{ relDir?: string; disabled?: boolean }>()
  if (typeof p.relDir !== 'string' || typeof p.disabled !== 'boolean') fail('relDir 与 disabled 必填')
  return { ok: true, disabled: await toggleSkill(home, p.relDir!, p.disabled!) }
})

// agents
route('GET', '/api/config/agents', 'required', async ({ home }) => ({
  profiles: listAgentProfiles(home), settings: readAgentsSettings(home),
}))
route('GET', '/api/config/agents/profile', 'required', async ({ home, url }) => {
  const file = url.searchParams.get('file') ?? ''
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.md$/.test(file)) fail('非法文件名', 'invalid_file')
  return readAgentProfile(home, file)
})
route('PUT', '/api/config/agents/profile', 'required', async ({ home, body }) => {
  const p = await body<{
    file?: string; name?: string; description?: string; fields?: AgentProfileFields
    presentKeys?: unknown; extraKeys?: unknown; body?: string; revision?: string
  }>()
  if (typeof p.file !== 'string' || typeof p.name !== 'string' || !p.name.trim()) fail('file 与 name 必填')
  if (!p.fields || typeof p.fields !== 'object') fail('fields 必填')
  const file = p.file!.endsWith('.md') ? p.file! : `${p.file}.md`, name = p.name!.trim()
  if (file.replace(/\.md$/, '') !== name) fail('文件名必须与 name 一致；改名请新建 profile 并删除旧的', 'name_file_mismatch')
  const strList = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
  const content = renderProfile(
    { name, description: optStr(p.description) ?? '', fields: p.fields!, presentKeys: strList(p.presentKeys), extraKeys: strList(p.extraKeys), body: optStr(p.body) ?? '' },
    existsSync(join(home, 'agents', file)) ? readAgentProfile(home, file) : undefined,
  )
  const revision = await saveAgentProfile(home, file, p.revision, content)
  return { ok: true, file, revision, profile: readAgentProfile(home, file) }
})
route('DELETE', '/api/config/agents/profile', 'required', async ({ home, body }) => {
  const p = await body<{ file?: string }>()
  if (typeof p.file !== 'string') fail('file 必填')
  await deleteAgentProfile(home, p.file!)
  return { ok: true }
})
route('PUT', '/api/config/agents/settings', 'required', async ({ home, body }) => {
  const p = await body<{ builtInEnabled?: boolean; disabledBuiltIns?: string[]; maxConcurrent?: number; revision?: string }>()
  const cur = readAgentsSettings(home), rev = reqRev(p.revision)
  if (cur.exists && cur.revision !== rev) throw new ConflictError('agents/settings.json 已被其他进程修改')
  const revision = await writeAgentsSettings(home, rev, {
    builtInEnabled: typeof p.builtInEnabled === 'boolean' ? p.builtInEnabled : cur.builtInEnabled,
    disabledBuiltIns: Array.isArray(p.disabledBuiltIns) ? p.disabledBuiltIns.filter((v): v is string => typeof v === 'string') : cur.disabledBuiltIns,
    maxConcurrent: typeof p.maxConcurrent === 'number' && p.maxConcurrent > 0 ? Math.floor(p.maxConcurrent) : cur.maxConcurrent,
  })
  return { ok: true, revision, settings: readAgentsSettings(home) }
})

// mcp
route('GET', '/api/config/mcp', 'required', async ({ home }) => readMcp(home))
route('PUT', '/api/config/mcp/servers', 'required', async ({ home, body }) => {
  const p = await body<{ servers?: Record<string, Record<string, unknown> | null>; revision?: string }>()
  return { ok: true, revision: await mergeMcp(home, reqRev(p.revision), p.servers ?? {}) }
})
route('PUT', '/api/config/mcp/server', 'required', async ({ home, body }) => {
  const p = await body<{ name?: unknown; enabled?: unknown; exposure?: unknown; revision?: unknown }>()
  const name = reqStr(p.name, 'name 必填'), rev = reqRev(p.revision)
  if (p.enabled !== undefined && typeof p.enabled !== 'boolean') fail('enabled 必须是布尔值')
  if (p.exposure !== undefined && p.exposure !== 'direct' && p.exposure !== 'deferred' && p.exposure !== 'codemode') {
    fail('exposure 只能是 direct / deferred / codemode')
  }
  return { ok: true, revision: await patchMcpServer(home, rev, name, { enabled: p.enabled as boolean | undefined, exposure: p.exposure as McpExposure | undefined }) }
})

// models + auth
route('GET', '/api/config/models', 'required', async ({ home }) => readModels(home))
route('PUT', '/api/config/models/override', 'required', async ({ home, body }) => {
  const p = await body<{ provider?: unknown; modelId?: unknown; override?: unknown; revision?: unknown }>()
  if (typeof p.provider !== 'string' || typeof p.modelId !== 'string') fail('provider 与 modelId 必填')
  const rev = reqRev(p.revision)
  if (p.override !== null && !isObj(p.override)) fail('override 必须是对象或 null')
  return { ok: true, revision: await mergeModelOverride(home, rev, p.provider as string, p.modelId as string, p.override as Record<string, unknown> | null) }
})

const buildCatalog = (home: string) => readModelCatalog(home, readSettings(home).data, readCachedCatalog(home))
route('GET', '/api/config/models/catalog', 'required', async ({ home }) => buildCatalog(home))
route('POST', '/api/config/models/catalog/refresh', 'required', async ({ home }) => {
  const catalog = await refreshCatalog(home, catalogCwd())
  return { ok: true, fetchedAt: catalog.fetchedAt, modelCount: catalog.models.length, ...buildCatalog(home) }
})
route('PUT', '/api/config/models/providers', 'required', async ({ home, body }) => {
  const p = await body<{ providers?: Record<string, Record<string, unknown> | null>; revision?: string }>()
  return { ok: true, revision: await mergeModels(home, reqRev(p.revision), p.providers ?? {}) }
})

function reqProvider(p: { providerName?: unknown; provider?: unknown }) {
  const name = (optStr(p.providerName) ?? '').trim()
  if (!name) fail('providerName 必填')
  return { name, entry: reqObj(p.provider, 'provider 必填') }
}
route('POST', '/api/config/models/test', 'required', async ({ home, body }) => {
  const p = await body<{ providerName?: unknown; provider?: unknown; model?: unknown }>()
  const { name, entry } = reqProvider(p)
  return testProviderModel(home, name, realProviderEntry(home, name, entry), reqObj(p.model, 'model 必填'))
})
route('POST', '/api/config/models/discover', 'required', async ({ home, body }) => {
  const { name, entry } = reqProvider(await body<{ providerName?: unknown; provider?: unknown }>())
  return discoverProviderModels(home, name, realProviderEntry(home, name, entry))
})

// plugins
route('GET', '/api/config/plugins', 'required', async ({ home }) => ({ packages: listPackages(home), revision: readSettings(home).revision }))
route('POST', '/api/config/plugins/entry', 'required', async ({ home, body }) => {
  const p = await body<{ action?: 'enable' | 'disable' | 'remove'; index?: number; revision?: string }>()
  if (typeof p.index !== 'number' || typeof p.revision !== 'string' || !p.action) fail('action、index 与 revision 必填')
  const mutation = applyPackagesMutation(home, p.action!, p.index!)
  if (mutation.refusals.length > 0) fail(mutation.refusals.join('；'), 'mutation_refused', 409)
  return {
    ok: true,
    ...mutateSettings(home, p.revision!, (s) => {
      if (JSON.stringify(s.packages) === JSON.stringify(mutation.packages)) return false
      if (mutation.packages.length === 0) delete s.packages; else s.packages = mutation.packages
      return true
    }),
  }
})
route('GET', '/api/config/plugins/builtin', 'required', async ({ home }) => {
  const extensions = listBuiltinExtensions(home)
  return { extensions, heartbeatDetected: extensions.some((e) => e.installed) }
})
route('POST', '/api/config/plugins/builtin/install', 'required', async ({ home, body }) =>
  installBuiltinExtension(home, reqStr((await body<{ id?: string }>()).id, 'id 必填')))
route('POST', '/api/config/plugins/builtin/uninstall', 'required', async ({ home, body }) =>
  uninstallBuiltinExtension(home, reqStr((await body<{ id?: string }>()).id, 'id 必填')))

// runtime-profile
route('GET', '/api/homes/runtime-profile', 'none', async ({ url }) => {
  const summary = requireHome(url.searchParams.get('home') ?? '')
  if (!summary.valid) fail(`该 pi home 不可用：${summary.path}`, 'home_invalid')
  const { chatOptions } = await import('./runtime-options.ts')
  const options = await chatOptions(summary.path)
  let revision = 0
  try { revision = profileRevisionOf(summary.path) } catch { revision = 0 }
  return {
    homeId: summary.id, revision,
    models: {
      candidates: options.models, default: options.defaultModel, defaultThinkingLevel: options.defaultThinkingLevel,
      isScoped: options.isScoped, scopeWarnings: options.scopeWarnings, thinkingLevelPins: options.thinkingLevelPins,
    },
    subagents: options.agents, cwdDefault: options.defaultCwd, sessionsRoot: options.sessionRoot,
    catalog: { fetchedAt: options.catalogFetchedAt },
  }
})
