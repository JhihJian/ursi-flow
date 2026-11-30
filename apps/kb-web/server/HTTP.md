# kb-web HTTP 接口契约

服务端默认监听 `0.0.0.0:8098`（环境变量 `KB_WEB_HOST`、`KB_WEB_PORT`）。独立访问时路径前缀为 `/api/*`；在 `shell-web` 与 Caddy 统一入口下挂载为 `/api/kb-web/*`（转发时重写为 `/api/*`）。

所有响应均为 `application/json; charset=utf-8`。错误统一返回：

```json
{
  "error": {
    "code": "bad_request | not_found | conflict | lint_failed | internal",
    "message": "可读错误原因",
    "issues": []
  }
}
```

---

## 1. 健康与配置

### `GET /api/health`
返回服务健康状态、当前规范化后的知识库位置 URI 与 `Git HEAD` 提交哈希（空仓时为 `null`）：

```json
{
  "ok": true,
  "kbHome": "file:///home/user/.ursi/kb",
  "headSha": "a1b2c3d4..."
}
```

### `GET /api/config`
返回当前知识库位置配置：

```json
{
  "kbHome": "file:///home/user/.ursi/kb",
  "rootDir": "/home/user/.ursi/kb",
  "headSha": "a1b2c3d4..."
}
```

### `PUT /api/config`
请求体：`{ "kbHome": "file:///abs/path | /abs/path | ~/kb" }`
- 仅接受本机位置；`ssh://...` 或相对路径返回 `400 bad_request`（错误信息包含「必须是本机目录」）。
- 目标目录不存在时自动递归创建并初始化 Git 仓库（`git init`），持久化至 `$KB_WEB_STATE/config.json`。

---

## 2. Router Agent 只读检索接口（严格只读 `Git HEAD`）

### `GET /api/catalog`
查询参数（均可选）：
- `tag`：标签过滤（可多次传入 `?tag=device:nm105&tag=role:netops` 或逗号分隔）。默认命中任一标签并按命中标签数优先排序；传 `match=all` 时要求全部标签同时命中。支持完整 `key:value` 匹配，也支持裸值匹配（如 `nm105` 可命中 `device:nm105`）。
- `prefix`：相对目录前缀（如 `devices/`）。
- `q`：关键词检索（匹配 `title`、`when`、`tags`、`path` 权重高于正文）。

响应：
```json
{
  "headSha": "a1b2c3d4...",
  "total": 2,
  "entries": [
    {
      "path": "devices/nm105.md",
      "title": "nm105 网关运维与 dae 变更规程",
      "when": "涉及 nm105 主机登录、dae 规则修改、端口转发或排查断流时必读",
      "tags": ["project:ursi-flow", "device:nm105", "role:netops"],
      "lineCount": 42
    }
  ]
}
```

### `GET /api/docs`
查询参数：
- `paths`：逗号分隔的相对路径列表（如 `?paths=devices/nm105.md,roles/netops.md`），或重复 `path` 参数。

响应（仅从 `Git HEAD` 读取，工作区未提交文件视为 `missing`）：
```json
{
  "headSha": "a1b2c3d4...",
  "docs": [
    {
      "path": "devices/nm105.md",
      "title": "nm105 网关运维与 dae 变更规程",
      "when": "涉及 nm105 主机登录、dae 规则修改、端口转发或排查断流时必读",
      "tags": ["project:ursi-flow", "device:nm105", "role:netops"],
      "body": "## 关键路径与端口\n...",
      "raw": "---\ntitle: ...\n---\n...",
      "lineCount": 42
    }
  ],
  "missing": []
}
```

---

## 3. 工作台浏览与把关接口

### `GET /api/overview`
工作台首屏与刷新聚合快照：
- `kbHome`、`rootDir`、`headSha`
- `headEntries`：`Git HEAD` 中全部正式词条摘要数组
- `pendingChanges`：工作区所有未提交的 `.md` 变更数组（`{ path, status: 'A' | 'M' | 'D', title, when, tags, lineCount, addedLines, removedLines, lintIssues }`）
- `allTags`：`HEAD` 词条的标签统计 `[{ tag, count }]`

### `GET /api/entry?path=<relPath>`
获取单个词条的 `HEAD` 内容、工作区待审内容与 Diff、门禁校验结果及最近 10 条 Git 提交记录：
- 既不在 `HEAD` 也不在工作区时返回 `404 not_found`。
- 返回 `{ path, inHead, head, working, commits }`。

### `PUT /api/entry`
请求体：`{ "path": "devices/nm105.md", "content": "...", "commit": false, "message": "..." }`
- 将内容写入工作区对应 `.md` 文件（自动创建父目录，校验不越界、不穿过外部符号链接）。
- `commit: false`（默认，供 Agent 或草稿保存使用）：仅写入工作区，返回最新词条详情（含 `working.diff` 与 `working.lintIssues`）。
- `commit: true`（供人工在编辑器点「保存并入库」使用）：先执行门禁校验，不通过则不提交并返回 `422 lint_failed`；通过则单文件 `git commit --only` 入库。

### `DELETE /api/entry?path=<relPath>&commit=false`
- 删除工作区中的目标 `.md` 文件（若文件在 `HEAD` 中存在，删除后在「待审变更」中呈现为 `D` 状态等待确认；若加 `commit=true` 则直接提交删除到 `HEAD`）。

### `POST /api/changes/approve`
请求体：`{ "path": "devices/nm105.md", "message": "可选提交说明" }`（或批量 `{ "paths": ["..."] }`）
- 目标文件无未提交变更时返回 `409 conflict`。
- 非删除变更先跑门禁校验，存在违规项时返回 `422 lint_failed`（附 `issues` 数组）。
- 校验通过后执行 `git add -- <path>` 与 `git commit --only -m <msg> -- <path>`，刷新内存索引并返回 `{ ok: true, headSha, committedPaths }`。

### `POST /api/changes/discard`
请求体：`{ "path": "devices/nm105.md" }`
- 丢弃该路径的工作区未提交变更：`HEAD` 中已有该文件则恢复为 `HEAD` 内容，未跟踪的新文件直接删除并清理空父目录。
