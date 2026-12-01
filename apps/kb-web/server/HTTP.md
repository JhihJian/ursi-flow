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

### `GET /api/config` / `PUT /api/config`
- `GET` 返回 `{ kbHome, rootDir, headSha }`。
- `PUT` 接收 `{ "kbHome": "file:///abs/path | /abs/path | ~/kb", "cloneUrl"?: "git@github.com:..." }`：
  - 拒绝 `ssh://` 与相对路径的 `kbHome`（`400 bad_request`）；
  - 若提供 `cloneUrl`，自动将该 GitHub/Git 仓库 `git clone` 到目标目录并补齐 `AGENTS.md`。

### `GET /api/git/remote` / `POST /api/git/remote` / `POST /api/git/pull`
- `GET /api/git/remote`：返回 `{ hasOrigin, remoteUrl, branch, ahead, behind, ghAvailable, ghAuthenticated }`。
- `POST /api/git/remote`：接收 `{ remoteUrl }`，为当前知识库绑定或更新 `origin` 远端地址。
- `POST /api/git/pull`：从 `origin` 拉取最新 `main`（`git pull --ff-only`）并刷新 `headSha`。

---

## 4. GitHub PR 评审与合并接口（基于本机 `git` + `gh` CLI）

### `GET /api/prs`
- 调用 `gh pr list` 返回当前仓库 Open PR 列表：`{ ghAvailable, ghAuthenticated, prs: [{ number, title, headRefName, baseRefName, author, url, updatedAt, additions, deletions, changedFiles }] }`。

### `GET /api/prs/:number`
- 返回单个 PR 的元信息、所有变更 `.md` 知识文件的结构化门禁校验结果（`lintIssues`）、各文件 Diff 与完整内容。

### `POST /api/prs/:number/merge`
- 先对 PR 内所有非删除 `.md` 知识文件执行双体裁门禁校验（`card ≤ 150` 行、`article` 需 `## ` 且单节 `≤ 200` 行），不通过则返回 `422 lint_failed`；
- 通过后调用 `gh pr merge <number> --squash --delete-branch` 合入 `main`，并自动在本地执行 `git pull --ff-only` 更新 `HEAD`。

### `POST /api/prs/:number/close`
- 调用 `gh pr close <number>` 关闭 PR。

### `POST /api/prs/:number/worktree` / `DELETE /api/prs/:number/worktree`
- 为 `Revise 返工` 准备或清理该 PR 分支的独立 `git worktree` 路径，使 Agent 在不切换主目录 `main` 的前提下直接修改 PR 分支并 `git push`。

---

## 2. Router Agent 只读检索与章节切片接口（严格只读 `Git HEAD`）

### `GET /api/search`（极简单一检索接口抽象）
查询参数：
- `q`：自由检索字符串（自然语言描述、设备名、项目名、问题关键词等，无需固定三维标签）。
- `limit`：可选，最大返回片段数（默认 `6`，上限 `20`）。

响应（仅从 `Git HEAD` 检索；若命中 `article` 长文的某个 `##` 章节则自动返回该章节切片，命中 `card` 词条则返回词条全文）：
```json
{
  "headSha": "a1b2c3d4...",
  "query": "nm105 DNS 上游分流",
  "total": 2,
  "snippets": [
    {
      "ref": "netops-gateway/01-architecture.md#DNS 防污染机制",
      "path": "netops-gateway/01-architecture.md",
      "kind": "article",
      "isIndex": false,
      "title": "网关流量分流原理与链路设计",
      "when": "需要理解网关整体分流逻辑、透明代理原理或评估架构变更影响时必读",
      "tags": ["ursi-flow", "netops"],
      "slicedSection": "DNS 防污染机制",
      "content": "## DNS 防污染机制\n...",
      "lineCount": 46,
      "score": 28
    }
  ]
}
```

### `GET /api/catalog`
查询参数（均可选）：
- `kind`：`card`（仅原子词条）或 `article`（仅体系长文），不传则返回全部。
- `tag`：标签过滤（可重复传参或逗号分隔，默认 `match=any`，传 `match=all` 要求全部命中；裸值如 `nm105` 可命中 `device:nm105`）。
- `prefix`：相对目录前缀（如 `netops-gateway/`）。
- `q`：关键词检索（匹配 `title`、`when`、`tags`、`sections[].heading` 与 `path` 高权重，正文低权重；同分下 `INDEX.md` 优先）。

响应：
```json
{
  "headSha": "a1b2c3d4...",
  "total": 2,
  "entries": [
    {
      "path": "netops-gateway/INDEX.md",
      "kind": "article",
      "isIndex": true,
      "title": "内网与边缘网关体系总纲",
      "when": "涉及网关拓扑、分流设计原则或查找具体主机操作规程时先读本总纲",
      "tags": ["project:ursi-flow", "role:netops"],
      "lineCount": 58,
      "sections": [
        { "heading": "全局拓扑与边界", "slug": "全局拓扑与边界", "lineCount": 24 },
        { "heading": "章节与规程导航", "slug": "章节与规程导航", "lineCount": 26 }
      ]
    },
    {
      "path": "netops-gateway/runbooks/device-nm105.md",
      "kind": "card",
      "isIndex": false,
      "title": "nm105 网关运维与 dae 变更规程",
      "when": "涉及 nm105 主机登录、dae 规则修改、端口转发或排查断流时必读",
      "tags": ["project:ursi-flow", "device:nm105", "role:netops"],
      "lineCount": 42,
      "sections": [
        { "heading": "关键路径与端口", "slug": "关键路径与端口", "lineCount": 18 }
      ]
    }
  ]
}
```

### `GET /api/docs`
查询参数：
- `paths`：逗号分隔的路径列表，或重复传 `path` 参数。**支持 `path/to/file.md#章节标题`（URL 编码 `#` 为 `%23`）按章节精确切片读取！**

响应（仅从 `Git HEAD` 读取，工作区未提交文件或不存在的 `#章节` 列入 `missing`）：
```json
{
  "headSha": "a1b2c3d4...",
  "docs": [
    {
      "path": "netops-gateway/01-architecture.md",
      "requestedRef": "netops-gateway/01-architecture.md#DNS 防污染机制",
      "slicedSection": "DNS 防污染机制",
      "kind": "article",
      "isIndex": false,
      "title": "网关流量分流原理与链路设计",
      "when": "需要理解网关整体分流逻辑、透明代理原理或评估架构变更影响时必读",
      "tags": ["project:ursi-flow", "role:netops"],
      "body": "## DNS 防污染机制\n...",
      "raw": "---\nkind: article\n...",
      "lineCount": 46,
      "sections": [
        { "heading": "核心设计取舍", "slug": "核心设计取舍", "lineCount": 65 },
        { "heading": "DNS 防污染机制", "slug": "dns-防污染机制", "lineCount": 46 }
      ]
    }
  ],
  "missing": []
}
```

---

## 3. 工作台浏览与把关接口

### `GET /api/overview`
返回 `{ kbHome, rootDir, headSha, headEntries, pendingChanges, allTags }`：
- `headEntries` 与 `pendingChanges` 均携带 `kind`（`'card' | 'article'`）、`isIndex` 与 `sections` 章节大纲信息。

### `GET /api/entry?path=<relPath>` / `PUT /api/entry` / `DELETE /api/entry`
- 读取、写入或删除单个工作区知识文档（`PUT` 加 `commit: true` 时先执行对应体裁的门禁校验再单文件提交）。

### `POST /api/changes/approve` / `POST /api/changes/discard`
- `approve`：按文档 `kind`（`card` 限全文 ≤ 150 行，`article` 要求含 `##` 分节且单节 ≤ 200 行）执行门禁校验，通过后单文件 `git commit --only` 合入 `HEAD`。
- `discard`：回退或清理工作区未提交变更。
