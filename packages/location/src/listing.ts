/**
 * 浏览协议：目录列表的输入联想规则。
 *
 * 用户在输入框里敲的是一串还没定型的文字，可能落在任何一层：设备名、目录、过滤前缀。
 * 这里给出把输入切成「要列的目录」与「过滤前缀」的规则，以及按前缀过滤条目的纯函数。
 * 本出口只定义说法，不发请求：列目录要走哪个 provider、怎么缓存、怎么并发，归调用方。
 */

import type { Location } from './index.ts'

export { isValidDevice } from './index.ts'

/** 目录里的一条。`note` 是给人看的补充（大小、时间），不参与过滤。 */
export interface DirEntry {
  name: string
  note?: string
}

/** 一次列目录的结果。`parent` 为 null 表示已到顶（设备根）。 */
export interface DirListing {
  location: Location
  parent: Location | null
  entries: DirEntry[]
}

/**
 * 把输入框内容切成「要列的目录」与「过滤前缀」。规则只有一条：
 * 取最后一个 `/` 之前为 dir、之后为 prefix；并把本机简写与设备名简写补齐成可解析的位置。
 *
 * - `''` → `{ dir: '~', prefix: '' }`
 * - `'~'` → `{ dir: '~', prefix: '' }`
 * - `'~/de'` → `{ dir: '~', prefix: 'de' }`
 * - `'/data/de'` → `{ dir: '/data', prefix: 'de' }`
 * - `'/data/'` → `{ dir: '/data/', prefix: '' }`
 * - `'/de'` → `{ dir: '/', prefix: 'de' }`
 * - `'/'` → `{ dir: '/', prefix: '' }`
 * - `'ssh://nm105'` → `{ dir: 'ssh://nm105/', prefix: '' }`
 * - `'ssh://nm105/srv/ap'` → `{ dir: 'ssh://nm105/srv', prefix: 'ap' }`
 * - `'ssh://'` → `{ dir: 'ssh://', prefix: '' }`，交给调用方按设备清单联想。
 */
export function splitInput(input: string): { dir: string; prefix: string } {
  const sep = input.indexOf('://')
  const head = sep < 0 ? '' : input.slice(0, sep + 3)
  const rest = input.slice(head.length)

  // `ssh://` 只剩 scheme：设备名还没开始敲，联想归调用方。
  if (rest === '') return { dir: head || '~', prefix: '' }

  const cut = rest.lastIndexOf('/')
  // 没有斜杠：本机简写原样给出（`~` 交给 parse 结合 home），设备名补上根路径。
  if (cut < 0) return { dir: head ? `${head}${rest}/` : rest, prefix: '' }

  const prefix = rest.slice(cut + 1)
  // 输入末尾是斜杠：目录就是它，前缀为空。
  if (prefix === '') return { dir: head ? `${head}${rest}` : rest, prefix }

  const before = rest.slice(0, cut)
  return { dir: head ? `${head}${before}` : before || '/', prefix }
}

/**
 * 目录拼子项：`dir` 以斜杠结尾就直拼，否则补一个。目录必须非空。
 *
 * - `('~/', 'pro')` → `'~/pro/'`
 * - `('file:///data', 'api')` → `'file:///data/api/'`
 * - `('ssh://nm105', 'srv')` → `'ssh://nm105/srv/'`
 *
 * 尾斜杠是联想协议的「往下钻」语义：拼出来的目标直接可再切分、可继续列子目录。
 */
export function joinDir(dir: string, name: string): string {
  if (!dir) throw new Error('joinDir：dir 不能为空')
  return (dir.endsWith('/') ? dir : `${dir}/`) + name + '/'
}

/** 按 prefix 过滤：前缀匹配，大小写不敏感，保持原顺序；空串返回全部。 */
export function filterEntries(entries: DirEntry[], prefix: string): DirEntry[] {
  if (prefix === '') return entries.slice()
  const needle = prefix.toLowerCase()
  return entries.filter((entry) => entry.name.toLowerCase().startsWith(needle))
}

/** 唯一命中时返回该条目名，否则 null。用于 Tab 补全与回车直进。 */
export function pickCandidate(entries: DirEntry[], prefix: string): string | null {
  const matched = filterEntries(entries, prefix)
  return matched.length === 1 ? matched[0].name : null
}
