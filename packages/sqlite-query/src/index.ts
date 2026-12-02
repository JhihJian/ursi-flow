/** 注入的一次性命令执行函数；与资源引擎的 `exec` 同形，但本包不依赖引擎。 */
export interface ExecResult { exitCode: number; stdout: string; stderr: string; timedOut: boolean }
export type Exec = (cwdUri: string, command: string, args?: string[], timeoutMs?: number) => Promise<ExecResult>

export type SqliteRow = Record<string, unknown>

/** 错误形状与资源引擎一致：`{ code, status, message }`。 */
export class SqliteQueryError extends Error {
  code: string
  status: number
  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'SqliteQueryError'
    this.code = code
    this.status = status
  }
}

const QUERY_TIMEOUT_MS = 10_000

function assertValidSegments(segments: string[]): void {
  if (segments.length === 0) throw new SqliteQueryError('bad_request', 400, 'SQLite 目标路径不能为空')
  for (const seg of segments) {
    // eslint-disable-next-line no-control-regex
    if (seg === '' || seg === '.' || seg === '..' || /[/\\\u0000-\u001f]/.test(seg) || [...seg].length > 255) {
      throw new SqliteQueryError('bad_request', 400, `非法名称：${JSON.stringify(seg)}`)
    }
  }
}

/**
 * 只读查询：`rootUri` 是库所在的根位置，`segments` 是根内的库文件路径。
 * 实现是 `sqlite3 -readonly -json <文件> <SQL>`，只读由连接标志保证，写语句必然失败。
 * 目标机器没有 `sqlite3` 时返回 `sqlite_unavailable`。
 */
export function createSqliteQuery(exec: Exec) {
  return async function sqliteQuery(rootUri: string, segments: string[], sql: string): Promise<SqliteRow[]> {
    if (!sql.trim()) throw new SqliteQueryError('bad_request', 400, 'SQL 不能为空')
    // 以 `.` 开头会被 sqlite3 当成 shell 点命令（如 .shell），必须挡住
    if (sql.trimStart().startsWith('.')) throw new SqliteQueryError('bad_request', 400, 'SQL 不能以 . 开头')
    assertValidSegments(segments)
    // `./` 前缀防止以 `-` 开头的文件名被当成选项；路径段已校验，不会越出根
    const file = `./${segments.join('/')}`
    const res = await exec(rootUri, 'sqlite3', ['-readonly', '-json', file, sql], QUERY_TIMEOUT_MS)
    if (res.timedOut) throw new SqliteQueryError('io', 500, 'SQLite 查询超时')
    if (res.exitCode === 127) throw new SqliteQueryError('sqlite_unavailable', 503, 'sqlite3 命令不存在')
    if (res.exitCode !== 0) {
      const line = res.stderr.split('\n').find((l) => l.trim()) ?? 'SQLite 查询失败'
      if (/unable to open database/i.test(line)) throw new SqliteQueryError('not_found', 404, line)
      throw new SqliteQueryError('bad_request', 400, line)
    }
    const out = res.stdout.trim()
    return out ? (JSON.parse(out) as SqliteRow[]) : []
  }
}
