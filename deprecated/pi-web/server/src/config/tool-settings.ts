import { HomeError } from '../shared/pi-home.ts'

export const SETTINGS_BUILTIN_TOOLS = ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash'] as const
const DEFAULT_TOOLS = ['read', 'bash', 'edit', 'write']
const SHELL_TOOLS = new Set(['bash', 'powershell'])
const isMod = (e: string) => e.startsWith('+') || e.startsWith('-')

export function resolveDefaultToolEntries(entries: readonly string[]): string[] {
  const plain = entries.filter((e) => !isMod(e))
  const tools = plain.length > 0 || entries.length === 0 ? plain : [...DEFAULT_TOOLS]
  for (const e of entries) {
    if (!isMod(e)) continue
    const name = e.slice(1), idx = tools.indexOf(name)
    if (e.startsWith('+') && idx === -1 && name) tools.push(name)
    else if (e.startsWith('-') && idx !== -1) tools.splice(idx, 1)
  }
  return tools
}

export function readDefaultTools(settings: Record<string, unknown>): string[] | undefined {
  return Array.isArray(settings.defaultTools) ? settings.defaultTools.filter((e): e is string => typeof e === 'string') : undefined
}

export function isPowerShellToolEnabled(defaultTools: readonly string[] | undefined, platform: NodeJS.Platform = process.platform): boolean {
  return platform === 'win32' && defaultTools?.includes('powershell') === true && !defaultTools.includes('bash')
}

function replaceShellTool(toolNames: readonly string[], usePowerShell: boolean): string[] {
  const shell = usePowerShell ? 'powershell' : 'bash'
  return [...new Set(toolNames.map((n) => (SHELL_TOOLS.has(n) ? shell : n)))]
}

export function resolvedToolsOf(entries: readonly string[] | undefined, platform: NodeJS.Platform = process.platform): string[] {
  const tools = entries === undefined ? DEFAULT_TOOLS : resolveDefaultToolEntries(entries)
  return replaceShellTool(tools, isPowerShellToolEnabled(entries, platform))
}

export function builtinToolsOf(entries: readonly string[] | undefined, platform: NodeJS.Platform = process.platform): string[] {
  const tools = entries === undefined ? DEFAULT_TOOLS : resolveDefaultToolEntries(entries)
  const shells = platform === 'win32' ? [...SHELL_TOOLS] : ['bash']
  return SETTINGS_BUILTIN_TOOLS.filter((name) => (name === 'bash' ? shells : [name]).some((t) => tools.includes(t)))
}

export function withBuiltinTools(
  entries: readonly string[] | undefined, selected: readonly string[], platform: NodeJS.Platform = process.platform,
): string[] | undefined {
  const shell = isPowerShellToolEnabled(entries && resolveDefaultToolEntries(entries), platform) ? 'powershell' : 'bash'
  const managed = platform === 'win32' ? [...SETTINGS_BUILTIN_TOOLS, 'powershell'] : [...SETTINGS_BUILTIN_TOOLS]
  const kept = (entries ?? []).filter((e) => !managed.includes(isMod(e) ? e.slice(1) : e))
  const wanted: string[] = SETTINGS_BUILTIN_TOOLS.filter((n) => selected.includes(n)).map((n) => (n === 'bash' ? shell : n))
  if (kept.some((e) => !isMod(e))) return [...new Set([...wanted, ...kept])]
  const next = [
    ...kept,
    ...DEFAULT_TOOLS.filter((n) => !wanted.includes(n)).map((n) => `-${n}`),
    ...wanted.filter((n) => !DEFAULT_TOOLS.includes(n)).map((n) => `+${n}`),
  ]
  return next.length > 0 ? next : undefined
}

export function withPowerShell(entries: readonly string[] | undefined, enabled: boolean, platform: NodeJS.Platform = process.platform): string[] {
  const current = resolvedToolsOf(entries, platform)
  const next = replaceShellTool(current, enabled)
  if (!current.some((n) => SHELL_TOOLS.has(n))) next.push(enabled ? 'powershell' : 'bash')
  return next
}

export function assertBuiltinToolNames(value: unknown): string[] {
  if (!Array.isArray(value)) throw new HomeError('builtinTools 必须是数组', 400, 'invalid_request')
  const names: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !(SETTINGS_BUILTIN_TOOLS as readonly string[]).includes(item)) {
      throw new HomeError(`未知的内置工具：${String(item)}`, 400, 'invalid_request')
    }
    if (!names.includes(item)) names.push(item)
  }
  return names
}
