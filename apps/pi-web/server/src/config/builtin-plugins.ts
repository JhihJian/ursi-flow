import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HomeError } from '../shared/pi-home.ts'

export interface BuiltinExtension { fileName: string; sourceRelative: string; description: string }
export interface BuiltinExtensionEntry {
  id: string; fileName: string; description: string; sourceAvailable: boolean
  installed: boolean; installedPath: string | null
}
export interface InstallResult { ok: true; fileName: string; replaced: boolean; installedPath: string }

const REPO_APP_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
export const BUILTIN_EXTENSIONS: BuiltinExtension[] = [{
  fileName: 'pi-session-heartbeat.ts',
  sourceRelative: 'extension/pi-session-heartbeat.ts',
  description: '会话心跳：把运行中的会话写进 state/running-sessions，让 pi-web 会话视图看到绿点',
}]

const findExt = (id: string) => {
  const ext = BUILTIN_EXTENSIONS.find((i) => i.fileName === id)
  if (!ext) throw new HomeError(`没有这个内置扩展：${id}`, 404, 'builtin_not_found')
  return ext
}

/** extensions/ 下是否装了心跳扩展（内置插件安装页与 live-sessions 共用）。 */
export function detectPlugin(home: string): boolean {
  const base = join(home, 'extensions', 'pi-session-heartbeat')
  return [
    `${base}.ts`,
    `${base}.js`,
    join(base, 'index.ts'),
    join(base, 'index.js'),
  ].some((path) => existsSync(path))
}

export const isExtensionInstalled = (home: string, _fileName: string): boolean => detectPlugin(home)

export function listBuiltinExtensions(home: string): BuiltinExtensionEntry[] {
  return BUILTIN_EXTENSIONS.map((ext) => {
    const installed = isExtensionInstalled(home, ext.fileName)
    return {
      id: ext.fileName, fileName: ext.fileName, description: ext.description,
      sourceAvailable: existsSync(join(REPO_APP_ROOT, ext.sourceRelative)),
      installed, installedPath: installed ? join(home, 'extensions', ext.fileName) : null,
    }
  })
}

export function installBuiltinExtension(home: string, id: string): InstallResult {
  const ext = findExt(id)
  const source = join(REPO_APP_ROOT, ext.sourceRelative)
  if (!existsSync(source)) throw new HomeError(`内置扩展源文件缺失：${ext.sourceRelative}`, 500, 'builtin_source_missing')
  const dir = join(home, 'extensions'), target = join(dir, ext.fileName)
  mkdirSync(dir, { recursive: true })
  const replaced = existsSync(target)
  const temp = join(tmpdir(), `${basename(ext.fileName)}.${process.pid}.${Date.now()}.tmp`)
  try { copyFileSync(source, temp); renameSync(temp, target) }
  catch (cause) {
    rmSync(temp, { force: true })
    throw new HomeError(`安装失败：${cause instanceof Error ? cause.message : String(cause)}`, 500, 'builtin_install_failed')
  }
  return { ok: true, fileName: ext.fileName, replaced, installedPath: target }
}

export function uninstallBuiltinExtension(home: string, id: string): { ok: true; fileName: string } {
  const ext = findExt(id)
  const stem = join(home, 'extensions', ext.fileName.replace(/\.ts$/, ''))
  for (const p of [`${stem}.ts`, `${stem}.js`, join(stem, 'index.ts'), join(stem, 'index.js')]) rmSync(p, { force: true })
  return { ok: true, fileName: ext.fileName }
}
