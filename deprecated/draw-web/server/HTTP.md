# draw-web HTTP 契约

服务端 `apps/draw-web/server`（`@ursi/draw-web-server`）默认监听 `0.0.0.0:8100`，路由前缀 `/api`。JSON 响应与错误形状来自 `@ursi/http-server`：成功直接返回资源本体，失败返回 `{ error: { code, message } }`，不缓存。

工作台里经入口前缀 `/api/draw-web` 访问，代理把前缀换成 `/api`（开发期看 `apps/shell-web/vite.config.ts`，生产看 `deploy/Caddyfile.tmpl`）。

## 环境变量

| 键 | 默认值 | 作用 |
| --- | --- | --- |
| `DRAW_WEB_HOST` | `0.0.0.0` | 监听地址 |
| `DRAW_WEB_PORT` | `8100` | 监听端口 |
| `DRAW_WEB_DB` | `$URSI_HOME/draw-web/draw.db` | sqlite 库路径，父目录按需创建 |
| `DRAW_WEB_STATIC_DIR` | `apps/draw-web/web/dist` | 独立入口的静态产物目录 |
| `DRAW_WEB_ASSETS_DIR` | `@excalidraw/excalidraw` 的 `dist/prod` | 字体与素材目录 |

## 集合

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/collections` | `{ collections: Array<{ id, name, description, createdAt, updatedAt, boardCount }> }`，按名字排序 |
| `POST /api/collections` | body `{ name, description? }`，201 返回集合本体 |
| `PATCH /api/collections/:id` | body `{ name?, description? }`，返回更新后的集合 |
| `DELETE /api/collections/:id[?cascade=1]` | 集合非空且不带 `cascade=1` 时 409 `collection_not_empty`；带 `cascade=1` 连画布一起删 |

- `name` 去首尾空白后不能为空，超过 200 字截断；`description` 超过 500 字截断。
- 空库首次打开会自动建一个名为「未分组」的集合，重复打开不会重复插入。

## 画布

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/boards[?collectionId=]` | `{ boards: Array<{ id, collectionId, title, elementCount, createdAt, updatedAt }> }`，按 `updatedAt` 倒序，不含场景 |
| `GET /api/boards/:id` | 画布本体，多一个 `scene` 字段 |
| `POST /api/boards` | body `{ collectionId, title, scene?, elementCount? }`，201 返回画布本体 |
| `PATCH /api/boards/:id` | body `{ title?, collectionId?, scene?, elementCount? }`，返回画布本体 |
| `DELETE /api/boards/:id` | 删除，不存在时 404 |

- `scene` 是 Excalidraw 序列化后的 JSON **文本**，服务端不解析它的结构，只按 id 原样存取。
- 请求体上限：写画布 32MB（带图片的画布能到几 MB），其余写请求 800KB。
- `elementCount` 由前端在保存时给出，服务端按原值保存，用于列表展示。

## 字体与素材

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/fonts/*` | 按相对路径读出 `DRAW_WEB_ASSETS_DIR` 下的文件 |

Excalidraw 运行时按 `fonts/<family>/<file>.woff2` 相对路径取字体，前端把 `window.EXCALIDRAW_ASSET_PATH` 设为 `/api/draw-web/fonts/`（模块工厂在创建时写入，早于编辑器挂载）。路径中的 `..` 被拒绝（403），文件不存在返回 404。响应带一年 `immutable` 缓存。

## 健康检查

`GET /api/health` 返回 `{ ok: true, dbPath }`。
