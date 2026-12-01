# kb-web HTTP 接口契约

服务端默认监听 `0.0.0.0:8098`（环境变量 `KB_WEB_HOST`、`KB_WEB_PORT`）。独立访问时路径前缀为 `/api/*`；在 `shell-web` 与统一代理下挂载为 `/api/kb-web/*`（转发时重写为 `/api/*`）。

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

Agent 与人在 shell 里用的是 `kb` 命令行而不是这些接口，见 [SPEC.md 的 Agent 命令行入口](./SPEC.md#agent-命令行入口)。CLI 直接调仓储实现，不经 HTTP，也不要求服务在线。

---

## 1. 健康与目录配置

### `GET /api/health`
返回服务健康状态、当前知识库位置 URI 与 `Git HEAD` 提交哈希（空仓时为 `null`）：

```json
{
  "ok": true,
  "kbHome": "file:///home/user/.ursi/kb",
  "headSha": "a1b2c3d4..."
}
```

### `GET /api/config` / `PUT /api/config`
- `GET` 返回 `{ kbHome, rootDir, headSha }`。
- `PUT` 接收 `{ "kbHome": "file:///abs/path | /abs/path | ~/kb", "bootstrapBaseline"?: true }`：
  - 拒绝 `ssh://` 与相对路径；
  - 默认自动初始化 Git 仓库、`AGENTS.md` 与冷启动兜底结构卡 `S0-未分化前沿苗圃.md`。

---

## 2. 只读基线检索与结构森林导航（严格只读 `Git HEAD`）

### `GET /api/search?q=<query>&limit=<n>`
多域加权 Okapi BM25 检索（按 `title`、`cues`、结构入港思考原因与正文打分，剥离 SVG 标签语法噪音并保留图内文本标签）：
- 返回 `{ headSha, query, total, snippets }`；
- 每条 `snippet` 附带命中卡片全文、同组孪生续卡（`twins`）、所属结构卡路径及单行入港原因（`placements`）、前序有效参考（`refs`）与后继被引（`citedBy`）。

### `GET /api/forest`
返回 `{ headSha, roots, nursery }`：
- `roots`：常规根结构卡森林树（每个节点含 `2~4` 个差异分叉端口、独立逻辑单元数 `unitCount` 与各挂载项的 `{ id, kind, title, twinIds, reason, childNode? }`）；
- `nursery`：`S0-未分化前沿苗圃` 结构节点。

### `GET /api/cards`
查询已确认基线卡片列表，可选参数：
- `kind=knowledge|structure`
- `q=<关键词>`
- `sort=id|cited`（默认按编号序，`cited` 按反向被引频次排序）

### `GET /api/cards/:id`
读取单张已确认基线卡片详情（`42`、`42a`、`S0`、`S3` 等），含完整 Markdown 原文、同组孪生卡、结构归属路径、`refs`、`citedBy` 或结构分叉端口列表。

---

## 3. 工作台概览与单轨延迟赋号入盒接口

### `GET /api/overview`
返回 `{ kbHome, rootDir, headSha, cards, forest, drafts, stats }`。

### `POST /api/drafts` / `GET /api/drafts/:draftId` / `PUT /api/drafts/:draftId` / `DELETE /api/drafts/:draftId`
管理待入盒草稿队列，支持四类动作（`action`）：
- `create_knowledge`：新建主知识卡（无需预填编号，声明 `title`、`content`、`cues`、`refs` 与至少一条 `placements: [{ structureId, portName, reason }]`）；
- `create_twin`：新建同源孪生续卡（指定 `mainId`，复用主卡结构槽位，不触发结构重平衡）；
- `update_card`：修订既有知识卡或结构卡（修改 `title` 时自动同步重命名 `{id}-{title}.md`，不破坏引用）；
- `evolve_structure`：原子执行单张或多张结构卡的新建、分叉抽枝分裂、苗圃收编、合并或旋转换根。

每次创建或更新草稿都会在内存基线副本上模拟并立即返回 `lintIssues` 与 `previewFiles`。

### `POST /api/drafts/:draftId/approve`
- 基于最新 `Git HEAD` 执行全库五项门禁校验；
- 若存在任何 `lintIssues` 则返回 `422 lint_failed` 且不产生 Git 提交；
- 校验通过则原子分配正式编号（如 `42`、`42a`、`S1`），写入/重命名对应 `.md` 文件并生成 `git commit`。

### `DELETE /api/cards/:id`
- 安全删除已入盒卡片：若仍被其他卡片 `refs` 引用、被父结构卡挂载，或删除结构卡会导致下属主知识卡失联，则返回 `422 lint_failed` 并列出受影响方。
