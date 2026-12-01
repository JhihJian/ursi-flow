# `@ursi/entity` — 公共实体与跨应用动作契约

无外部依赖的纯函数契约包，前后端共用。解决「各应用怎么统一表达手头的工作与产物、怎么留存跨应用调用关联」的问题，不提供任何服务端进程或公共数据库。

## 核心导出

1. **实体身份（`EntityUri`）**
   - 格式：`entity://<app>/<object|item>/<kind>/<localId>`
   - 函数：`parseEntityUri`、`buildEntityUri`、`tryParseEntityUri`、`isEntityUri`
2. **实体卡片与查询接口**
   - `ObjectStatus`：`'pending' | 'in_progress' | 'completed'`
   - `EntityCard`：公共固定字段 + 应用自控槽位（`badges` / `fields` / `excerpt`）
   - `EntityRelation`：`{ from, to, verb, createdAt }`
   - `EntityProvider`：`meta()`、`listObjects(filter)`、`resolve(uris)`
3. **跨应用动作契约与包装器**
   - `ActionInput<TPayload>`：强制携带 `caller: EntityUri`
   - `ItemAction` / `ObjectAction`
   - `invokeItemAction` / `invokeObjectAction`：自动校验 `caller` 与返回类型，并调用调用方的 `saveRelation` 落盘关联

## 测试

```bash
npm run test -w @ursi/entity
npm run typecheck -w @ursi/entity
```
