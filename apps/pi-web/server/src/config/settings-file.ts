import { join } from 'node:path'
import { openSync, closeSync, readFileSync, writeFileSync, fstatSync, existsSync, renameSync } from 'node:fs'
import { ConflictError, readSnapshotSync, writeSnapshot, type FileSnapshot } from '../shared/rw.ts'

const render = (data: SettingsData): string => JSON.stringify(data, null, 2)
export type SettingsData = Record<string, unknown>
export interface SettingsSnapshot extends FileSnapshot<SettingsData> { path: string }
export const settingsPath = (home: string): string => join(home, 'settings.json')

export function readSettings(home: string): SettingsSnapshot {
  const path = settingsPath(home)
  const snap = readSnapshotSync<SettingsData>(path, (text) => {
    const parsed = JSON.parse(text) as unknown
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json 的顶层必须是对象')
    return parsed as SettingsData
  })
  return { ...snap, path }
}

export function mutateSettings(home: string, expectedRevision: string, mutator: (settings: SettingsData) => boolean): { changed: boolean; revision: string } {
  const snap = readSettings(home)
  if (snap.revision !== expectedRevision) throw new ConflictError('settings.json 已被其他进程修改，请刷新后重试')
  if (!mutator(snap.data)) return { changed: false, revision: snap.revision }
  const path = settingsPath(home), dir = path.slice(0, path.lastIndexOf('/')), name = path.slice(path.lastIndexOf('/') + 1)
  const writeFd = (p: string, data: Buffer, mode = 0o644) => {
    const fd = openSync(p, 'w', mode)
    try { writeFileSync(fd, data) } finally { closeSync(fd) }
  }
  if (existsSync(path)) writeFd(join(dir, `${name}.bak-manager`), readFileSync(path))
  const tmp = join(dir, `.${name}.manager-tmp`)
  writeFd(tmp, Buffer.from(render(snap.data), 'utf8'), 0o600)
  renameSync(tmp, path)
  const fd = openSync(path, 'r')
  try { const i = fstatSync(fd); return { changed: true, revision: `${Math.round(i.mtimeMs)}.${i.size}` } }
  finally { closeSync(fd) }
}

export async function writeSettings(home: string, expectedRevision: string, data: SettingsData): Promise<string> {
  await writeSnapshot(settingsPath(home), expectedRevision, () => render(data))
  return readSettings(home).revision
}
