/**
 * 实体身份契约（EntityUri）：
 *
 *   entity://<app>/<object|item>/<kind>/<localId>
 *
 * 纯函数实现，无外部依赖，浏览器与 Node 共用。
 */

export type EntityType = 'object' | 'item'

export type EntityUri = `entity://${string}/${EntityType}/${string}/${string}`

export type EntityErrorCode =
  | 'invalid_uri'
  | 'unsupported_scheme'
  | 'invalid_app'
  | 'invalid_entity_type'
  | 'invalid_kind'
  | 'invalid_local_id'

export class EntityError extends Error {
  readonly code: EntityErrorCode
  constructor(code: EntityErrorCode, message: string) {
    super(message)
    this.name = 'EntityError'
    this.code = code
  }
}

export interface ParsedEntityUri {
  uri: EntityUri
  app: string
  entityType: EntityType
  kind: string
  localId: string
}

const IDENT_PATTERN = /^[a-z0-9][a-z0-9._-]*$/

function encodeLocalId(localId: string): string {
  return encodeURIComponent(localId)
}

function decodeLocalId(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new EntityError('invalid_local_id', `实体 localId 编码非法：${segment}`)
  }
}

export function buildEntityUri(parts: {
  app: string
  entityType: EntityType
  kind: string
  localId: string
}): EntityUri {
  const app = parts.app.trim()
  if (!IDENT_PATTERN.test(app)) {
    throw new EntityError('invalid_app', `实体 app 非法：${parts.app}`)
  }
  if (parts.entityType !== 'object' && parts.entityType !== 'item') {
    throw new EntityError('invalid_entity_type', `实体类型必须是 object 或 item：${String(parts.entityType)}`)
  }
  const kind = parts.kind.trim()
  if (!IDENT_PATTERN.test(kind)) {
    throw new EntityError('invalid_kind', `实体 kind 非法：${parts.kind}`)
  }
  const localId = parts.localId.trim()
  if (!localId) {
    throw new EntityError('invalid_local_id', '实体 localId 不能为空')
  }
  return `entity://${app}/${parts.entityType}/${kind}/${encodeLocalId(localId)}` as EntityUri
}

export function parseEntityUri(input: string): ParsedEntityUri {
  const raw = input.trim()
  if (!raw) {
    throw new EntityError('invalid_uri', '实体 URI 不能为空')
  }
  const schemeEnd = raw.indexOf('://')
  if (schemeEnd < 0) {
    throw new EntityError('invalid_uri', `缺少 entity:// 前缀：${input}`)
  }
  const scheme = raw.slice(0, schemeEnd)
  if (scheme !== 'entity') {
    throw new EntityError('unsupported_scheme', `不支持的实体协议：${scheme}://`)
  }
  const rest = raw.slice(schemeEnd + 3)
  const parts = rest.split('/')
  if (parts.length !== 4) {
    throw new EntityError(
      'invalid_uri',
      `实体 URI 格式必须为 entity://<app>/<object|item>/<kind>/<localId>：${input}`,
    )
  }
  const [app, entityType, kind, encodedLocalId] = parts as [string, string, string, string]
  if (!IDENT_PATTERN.test(app)) {
    throw new EntityError('invalid_app', `实体 app 非法：${app}`)
  }
  if (entityType !== 'object' && entityType !== 'item') {
    throw new EntityError('invalid_entity_type', `实体类型必须是 object 或 item：${entityType}`)
  }
  if (!IDENT_PATTERN.test(kind)) {
    throw new EntityError('invalid_kind', `实体 kind 非法：${kind}`)
  }
  if (!encodedLocalId) {
    throw new EntityError('invalid_local_id', '实体 localId 不能为空')
  }
  const localId = decodeLocalId(encodedLocalId)
  if (!localId.trim()) {
    throw new EntityError('invalid_local_id', '实体 localId 不能为空')
  }
  const uri = buildEntityUri({ app, entityType, kind, localId })
  return { uri, app, entityType, kind, localId }
}

export function tryParseEntityUri(input: string): ParsedEntityUri | null {
  try {
    return parseEntityUri(input)
  } catch {
    return null
  }
}

export function isEntityUri(input: string): input is EntityUri {
  return tryParseEntityUri(input) !== null
}
