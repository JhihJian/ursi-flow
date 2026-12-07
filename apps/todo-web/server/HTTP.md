# 看板服务端契约

服务端读写 SUMM-Todo 的本机 SQLite 库，并向看板页面提供同源 HTTP API。任务与项目的实体定义来自本目录 [`core`](../core/src/task.rs) crate（`todo-core`，最早来自 SUMM-Todo），看板不再维护自己的字段表、枚举和状态机。所有日期字段使用 RFC 3339 字符串，统计周期按 UTC 计算。

## 配置

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `URSI_DATA_DIR` | `$HOME/.ursi` | 数据根目录 |
| `TODO_DB_PATH` | `$URSI_DATA_DIR/todo/todo.db` | 待办库文件 |
| `PORT` | `8090` | HTTP 端口，监听 `0.0.0.0` |
| `TODO_WEB_STATIC_DIR` | `../web/dist` | 静态文件目录，找不到文件时回退 `index.html` |

## 实体

实体即 `todo_core::Task` 与 `todo_core::Project`，序列化后原样返回。可选字段为空时省略键（与 `todo --json` 一致），前端按缺失或 `null` 处理。

任务（`Task`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | string | 两段式 `ursi-id` 编号 `D[A-Z]*[a-z]?`，由 `todo_core` 分配 |
| `title` | string | 标题，非空 |
| `content` | string? | 正文 |
| `project_id` | string? | 所属项目，空表示未归属 |
| `creator` | `human` \| `agent` | 创建者 |
| `created_at` | datetime | 创建时间 |
| `priority` | `high` \| `medium` \| `low` | 优先级 |
| `tags` | string[] | 标签 |
| `parent_id` | string? | 父任务 |
| `pre_id` | string? | 前置任务，顺序依赖 |
| `due` | datetime? | 截止时间 |
| `status` | `pending` \| `in_progress` \| `done` | 状态 |
| `assignee` | `human` \| `agent`? | 执行者 |
| `blocked_reason` | string? | 阻塞原因 |
| `result` | string? | 工作结果，Markdown 文本 |
| `artifacts` | string[] | 产出物 |
| `log` | string? | 工作过程的记录，Markdown 文本，跨状态迁移保留 |
| `started_at` | datetime? | 开始时间 |
| `finished_at` | datetime? | 完成或取消时间 |
| `updated_at` | datetime? | 更新时间 |

项目（`Project`）：`id`、`name`、`description?`、`path?`、`created_at`、`updated_at?`。

`path` 是项目目录，值为[位置契约](../../../packages/location/SPEC.md)的位置 URI：`file:///abs/path` 指本机，`ssh://<设备>/abs/path` 指远程设备。服务端把它当不透明字符串原样保存与返回，不校验、不展开 `~`、不访问文件系统。由 `todo` CLI 等其它写入方写进去的裸路径（如 `/abs/path`）也原样保留，接收方（看板前端、文件模块）按本机简写处理。

## 接口

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 返回 `ok` |
| `GET /api/projects?active_only=false` | 项目列表，附状态计数与累计完成时间 |
| `POST /api/projects` | 新建项目，返回 `{ "id": "..." }` |
| `PUT /api/projects/{id}` | 更新项目 |
| `DELETE /api/projects/{id}` | 删除项目，任务 `project_id` 置空 |
| `GET /api/tasks?project=&status=&period=&dates=` | 任务列表，`dates` 为逗号分隔的 `YYYY-MM-DD`，可多选 |
| `GET /api/tasks/search?q=&project=&status=&limit=` | 基于 `bm25-search` 的多字段加权检索，返回 `{ "hits": [...] }`（含 `ursi-id` 邻域） |
| `POST /api/tasks` | 新建任务（可携带 `parent_id`、`pre_id`、`relation` 自动派生 `ursi-id`），返回 `{ "id": "..." }` |
| `PUT /api/tasks/{id}` | 更新任务或切换状态 |
| `GET /api/tasks/{id}/neighbors` | 基于 `ursi-id` 的 $O(1)$ 隐含邻域查询，返回 `{ "congeners": [...], "adjacents": [...] }` |
| `POST /api/tasks/{id}/result/append` | 追加工作结果，返回 `{ "result": "..." }` |
| `DELETE /api/tasks/{id}` | 删除任务 |
| `GET /api/stats?period=daily\|weekly\|monthly\|all` | 周期统计 |
| `GET /api/stats/daily?days=7&project=` | 最近 `days` 天每天创建的任务数，缺失日期补 0 |

项目计数以 `{ "task_count": { "pending", "in_progress", "done" }, "total_time_minutes" }` 与项目字段平铺返回。

## 请求字段

项目：

```json
{ "name": "必填", "description": "可选", "path": "可选，位置 URI，如 file:///abs/path 或 ssh://nm105/abs/path" }
```

`path` 服务端不做形态校验，只去掉首尾空白后非空即保存；规范化（裸路径转 `file:///`）由看板前端在保存前完成，服务端与 CLI 写入的值不强制是 URI。

任务创建：

```json
{
  "title": "必填",
  "priority": "high|medium|low",
  "status": "pending|in_progress|done",
  "tags": ["..."],
  "project_id": "可选",
  "parent_id": "可选，直接建成该任务的子任务",
  "log": "可选，过程记录 Markdown",
  "result": "status 为 done 时必填，其余可选，工作结果 Markdown"
}
```

`parent_id` 指向已存在的任务，目标不存在返回 404；库里缺少 `parent_id` 列时返回 500。`log` 与 `result` 去掉首尾空白后为空视为未填写；只有直接新建 `done` 任务时 `result` 必填，缺失返回 400 `E_RESULT_REQUIRED`。`project_id` 为 `"unknown"` 时服务端自动确保内置 `Unknown` 项目存在；`GET /api/projects?active_only=false` 在 `Unknown` 没有任何任务时将其隐藏。

任务更新：

```json
{
  "title": "可选",
  "priority": "high|medium|low",
  "status": "pending|in_progress|done",
  "tags": ["..."],
  "project_id": "传 null 解除归属",
  "parent_id": "传 null 解除父子关系",
  "pre_id": "传 null 解除前置依赖",
  "blocked_reason": "传 null 清空",
  "result": "传 null 清空",
  "log": "传 null 清空"
}
```

更新时省略字段表示不改，传 `null` 表示清空。标题和项目名去掉首尾空白后不能为空；`priority` 与 `status` 只接受枚举值，非法值在反序列化阶段即返回 400。看板不提供 `content`、`due`、`assignee`、`artifacts` 的写入，读取时原样返回，写回时保持不变。

`parent_id` 与 `pre_id` 指向已存在的任务，指向自身返回 400 `E_INVALID_INPUT`，目标不存在返回 404；库里缺少对应列时返回 500 而不是静默丢弃。服务端不检查关系链是否成环，成环保护由看板在写入前完成，CLI 或其它写入方需要自行保证。

### 追加结果

`POST /api/tasks/{id}/result/append` 接受 `{ "text": "..." }`，去掉首尾空白后与已有 `result` 用空行分隔拼接，Markdown 结构保持不变。文本为空返回 400 `E_INVALID_INPUT`，任务不存在返回 404，库里没有 `result` 列返回 500。追加不触发状态机，已完成、已取消的任务同样可以追加。

## 状态机

状态迁移直接调用 `todo_core::Task::transition`，规则与 SUMM-Todo CLI 完全一致：

| 当前状态 | 允许迁移到 | 副作用 |
| --- | --- | --- |
| `pending` | `in_progress` | 进入进行中写 `started_at` |
| `in_progress` | `done`、`pending` | 完成写 `finished_at`；回到 `pending` 清空 `assignee` 与 `started_at` |
| `done` | `in_progress` | 撤销完成，清空 `result`、`artifacts` 与 `finished_at`，保留 `log` |

同一状态重复提交是幂等的，不会改写开始和完成时间。其余迁移返回 `E_INVALID_TRANSITION`。字段编辑不触发状态机，只有 `status` 提交且与当前状态不同时才迁移。

任务进入进行中时，服务端会把尚未进行中的祖先任务也依次推进到进行中（已完成的祖先跳过）。传播是尽力而为，失败不影响任务本身的写入。

## 查询与统计

- `GET /api/tasks` 的 `period` 只过滤已完成与已取消任务：`finished_at` 落在当天、本周一至今天或本月 1 日至今天；未完成任务不受周期限制；`all` 表示不限时间。
- `GET /api/tasks` 的 `dates` 按任务创建日期过滤，逗号分隔多个日期，任一日期命中即保留；任一日期格式错误返回 400。调用方在按天筛选时不传 `period`，不筛选时不传 `dates`。
- `GET /api/stats/daily` 的 `days` 取 1 到 31，默认 7，按创建日期统计；`project` 缺省时统计全部项目。
- 排序：未完成在前，按优先级和创建时间升序；已完成与已取消按 `finished_at` 降序。
- 统计的任务数与投入时间只计 `status = done` 且 `finished_at` 落在周期内的记录，投入时间按 `finished_at - started_at` 累计。
- `by_status` 覆盖全部三种状态：`done` 按完成时间落周期，其余按创建时间。
- 项目计数统计全部三种状态，累计时间只计已完成任务。

## 库结构

看板不建库、不迁移。启动时检查库中确实存在 `tasks` 与 `projects` 表，之后每次读写只使用库里实际存在的列：缺列按实体默认值读取，写入时跳过，因此可以读写包含或不包含 `pre_id`、`updated_at` 等后加列的待办库。

## 错误

错误响应为 `{ "error": "说明", "code": "错误码" }`。输入非法或状态迁移被拒绝返回 400，记录不存在返回 404，数据库错误返回 500。状态机相关错误码沿用 `todo_core::TodoError::code()`：`E_INVALID_TRANSITION`、`E_RESULT_REQUIRED`、`E_BLOCKED_REASON_REQUIRED`、`E_PARSE_ERROR`，其余输入错误为 `E_INVALID_INPUT`。
