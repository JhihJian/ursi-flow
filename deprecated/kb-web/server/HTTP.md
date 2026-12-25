# kb-server HTTP 接口契约

服务监听 `${KB_WEB_HOST:-127.0.0.1}:${KB_WEB_PORT:-8098}`。当设置了 `KB_WEB_STATIC_DIR` 时，非 `/api/*` 请求托管前端静态构建产物并回退至 `index.html`。所有 `/api/*` 路由均返回 `application/json; charset=utf-8`。

错误响应统一结构：
```json
{
  "error": {
    "code": "E_INVALID_LOCATION",
    "message": "可读错误说明",
    "issues": []
  }
}
```
状态码约定：`200` 成功；`400` 参数非法或位置 URI 不符合 `file:///abs/path`；`404` 指定卡片不存在；`409` 校验含阻断性 `error` 或基线冲突（`E_VALIDATION_FAILED` / `E_STALE_BASE`）；`500` 内部或写锁超时错误。

---

## 1. 健康检查与目录绑定配置

### `GET /api/health`
返回服务存活与当前绑定仓库概览：
```json
{
  "ok": true,
  "locationUri": "file:///home/user/.ursi/kb",
  "initialized": true,
  "headSha": "a1b2c3d4..."
}
```

### `GET /api/config`
返回当前绑定的本机知识库位置 URI 及初始化状态：
```json
{
  "locationUri": "file:///home/user/.ursi/kb",
  "initialized": true,
  "headSha": "a1b2c3d4..."
}
```

### `PUT /api/config`
切换绑定的本机知识库位置 URI（仅接受 `file:///abs/path`，目录需存在或允许初始化）：
- 请求体：`{ "locationUri": "file:///abs/path" }`
- 响应：同 `GET /api/config`。

### `POST /api/init`
在当前绑定的目录上初始化知识库版本仓（生成默认 `kb.config.json` 与同源 `AGENTS.md` 并完成首次提交，不创建假占位卡；已初始化时幂等返回当前状态）：
- 响应：同 `GET /api/config`。

---

## 2. 只读查询接口（映射 `kb-engine` 4 个只读根接口）

### `GET /api/cards` → `engine.list_cards()` + 问题计数概览
```json
{
  "locationUri": "file:///home/user/.ursi/kb",
  "initialized": true,
  "headSha": "a1b2c3d4...",
  "cards": [
    {
      "id": "32",
      "root": 32,
      "stem": "32",
      "title": "虚拟地址映射反查",
      "cues": ["FakeIP", "198.18.0.0/15"],
      "refs": ["19"],
      "created": "2026-12-01",
      "supersededBy": null
    }
  ],
  "issueCounts": { "error": 0, "warn": 1 }
}
```

### `GET /api/cards/{id}` → `engine.get_card(id)`
支持按正式 `id` 或兼容 `aliases` 查询；不存在返回 `404`（`E_CARD_NOT_FOUND`）：
```json
{
  "headSha": "a1b2c3d4...",
  "card": {
    "id": "32",
    "title": "虚拟地址映射反查",
    "body": "正文 Markdown（可含内嵌 <svg>...</svg>）",
    "cues": ["FakeIP"],
    "refs": ["19"],
    "created": "2026-12-01",
    "supersededBy": null
  },
  "raw": "---\nid: 32\n...",
  "congeners": [
    { "id": "32a", "title": "移动端FakeIP缓存特例", "supersededBy": null }
  ],
  "adjacents": [
    { "id": "31", "title": "透明网关路由分流", "supersededBy": null },
    { "id": "32A", "title": "客户端TTL缓存污染", "supersededBy": null },
    { "id": "33", "title": "QUIC握手嗅探盲区", "supersededBy": null }
  ],
  "links": {
    "refs": [{ "id": "19", "title": "DNS报文拦截时序", "supersededBy": null }],
    "mentions": [],
    "citedBy": [{ "id": "45", "title": "双栈代理回退策略", "supersededBy": null }],
    "supersededBy": null,
    "supersedes": []
  },
  "issues": [],
  "facets": {}
}
```

### `GET /api/search?q={query}&limit={limit}` → `engine.search()`
`limit` 缺省为 `10`（上限 `50`）：
```json
{
  "headSha": "a1b2c3d4...",
  "query": "FakeIP TTL",
  "hits": [
    {
      "card": {
        "id": "32A",
        "title": "客户端TTL缓存污染",
        "body": "完整卡片正文...",
        "cues": ["FakeIP", "TTL"],
        "refs": ["19"],
        "created": "2026-12-01",
        "supersededBy": null
      },
      "score": 6.42,
      "snippet": "命中摘要片段...",
      "congeners": [],
      "adjacents": [{ "id": "32", "title": "虚拟地址映射反查", "supersededBy": null }],
      "links": {
        "refs": [{ "id": "19", "title": "DNS报文拦截时序", "supersededBy": null }],
        "mentions": [],
        "citedBy": [],
        "supersededBy": null,
        "supersedes": []
      },
      "facets": {}
    }
  ]
}
```

### `GET /api/check` → `engine.check()`
```json
{
  "headSha": "a1b2c3d4...",
  "issues": [
    {
      "level": "warn",
      "code": "W_BODY_TOO_SHORT",
      "target": "32A",
      "message": "正文字数 112 低于建议下限 150",
      "hint": "补充前提条件与因果边界使论述自包含"
    }
  ]
}
```

---

## 3. 原子写事务接口（映射 `engine.commit()`）

### `POST /api/commit`
- 请求体：
```json
{
  "baseSha": null,
  "author": "agent:agy",
  "rationale": "新增客户端 TTL 污染分析",
  "idempotencyKey": "optional-key",
  "dryRun": false,
  "ops": [
    {
      "op": "create_card",
      "tempId": "$c1",
      "relation": { "kind": "adjacent", "target": "32" },
      "card": {
        "title": "客户端TTL缓存污染",
        "cues": ["FakeIP", "TTL"],
        "refs": ["19"],
        "body": "150–350 字自包含原子论述..."
      }
    }
  ]
}
```
- 成功响应（`200`）：
```json
{
  "status": "committed",
  "dryRun": false,
  "headSha": "e5f6g7h8...",
  "assignedIds": { "$c1": "32A" },
  "issues": []
}
```
（当 `dryRun: true` 时，`status` 为 `"dry_run"`，不改变基线；若存在 `level == "error"` 的问题则返回 `409` 并在 `error.issues` 中携带完整问题列表。）

---

## 4. Streamable HTTP MCP 端点

### `POST /api/mcp`（别名 `POST /mcp`）
随 `kb-web-server` 一并启动的标准无状态 MCP HTTP 端点（经入口反代后路径为 `/api/kb-web/mcp`），供局域网或远程 Agent 直接接入：
- 请求体为 JSON-RPC 2.0 对象或批量请求数组，支持 `initialize`、`notifications/*`、`ping`、`tools/list`、`tools/call`（复用 `kb-mcp` 的 `kb_list_cards`、`kb_search`、`kb_get_card`、`kb_check`、`kb_submit`、`kb_init`）。
- Notification 请求返回 `202 Accepted`；普通请求返回 `200 OK` 与 JSON-RPC 响应。
- 未传 `repo` 参数时直接复用当前 Web 服务绑定的 `KbEngine`（随界面目录切换实时同步）。
- `GET /api/mcp`、`DELETE /api/mcp` 返回 `405 Method Not Allowed`。

---

## 5. Agent 自动记忆回路 Hook 端点

### `POST /api/hooks/turn-start`
接收来自外部 Hook（如 `PreInvocation`）的回合锚定请求，按 `conversationId` 对 `stepIndex` 去重、登记 `activeTurn` 并判断是否需要注入首轮（或 `/compact` 后）检索提醒：
- 请求体：`{ "conversationId": "...", "transcriptPath": "...", "stepIndex": 1, "promptDigest": "...", "isCompact": false, "cwd": "..." }`
- 成功响应（`200`）：`{ "recorded": true, "injectReminder": true, "turnId": "1:..." }`

### `POST /api/hooks/turn-stop`
接收回合完结信号（`Stop`），校验与 `activeTurn` 匹配后投入后台串行提炼队列并立即返回：
- 请求体：`{ "conversationId": "...", "transcriptPath": "...", "cwd": "...", "lastUserInputDigest": "..." }`
- 成功响应（`202 Accepted`）：`{ "ok": true, "queued": true, "turnId": "1:..." }`
