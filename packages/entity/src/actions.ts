import { EntityError, parseEntityUri, type EntityUri } from './uri.ts'
import type {
  ActionInput,
  EntityRelation,
  ItemAction,
  ItemActionReceipt,
  ObjectAction,
  ObjectActionReceipt,
} from './types.ts'

export type SaveRelationFn = (relation: EntityRelation) => Promise<void> | void

function assertCaller(caller: EntityUri): EntityUri {
  const parsed = parseEntityUri(caller)
  return parsed.uri
}

export async function invokeItemAction<TPayload, TData>(options: {
  action: ItemAction<TPayload, TData>
  input: ActionInput<TPayload>
  verb: string
  saveRelation: SaveRelationFn
}): Promise<ItemActionReceipt<TData>> {
  const callerUri = assertCaller(options.input.caller)
  const receipt = await options.action({ ...options.input, caller: callerUri })
  if (receipt.entityType !== 'item') {
    throw new EntityError('invalid_entity_type', `期望返回 item，实际为：${String(receipt.entityType)}`)
  }
  const parsedTarget = parseEntityUri(receipt.entity)
  if (parsedTarget.entityType !== 'item') {
    throw new EntityError('invalid_entity_type', `返回 URI 类型不是 item：${receipt.entity}`)
  }
  await options.saveRelation({
    from: callerUri,
    to: parsedTarget.uri,
    verb: options.verb,
    createdAt: new Date().toISOString(),
  })
  return { ...receipt, entity: parsedTarget.uri }
}

export async function invokeObjectAction<TPayload, TExtra = void>(options: {
  action: ObjectAction<TPayload, TExtra>
  input: ActionInput<TPayload>
  verb: string
  saveRelation: SaveRelationFn
}): Promise<ObjectActionReceipt<TExtra>> {
  const callerUri = assertCaller(options.input.caller)
  const receipt = await options.action({ ...options.input, caller: callerUri })
  if (receipt.entityType !== 'object') {
    throw new EntityError('invalid_entity_type', `期望返回 object，实际为：${String(receipt.entityType)}`)
  }
  const parsedTarget = parseEntityUri(receipt.entity)
  if (parsedTarget.entityType !== 'object') {
    throw new EntityError('invalid_entity_type', `返回 URI 类型不是 object：${receipt.entity}`)
  }
  await options.saveRelation({
    from: callerUri,
    to: parsedTarget.uri,
    verb: options.verb,
    createdAt: new Date().toISOString(),
  })
  return { ...receipt, entity: parsedTarget.uri }
}
