# todo-cli

`todo-cli` 是 `todo-web` 的命令行工具，安装后提供二进制命令 `todo`，用于从终端或自动化脚本直接记录已完成的任务。

## 安装

```bash
cargo install --path apps/todo-web/cli
```

## 环境变量配置

`todo` 通过设备上的环境变量决定写入目标（默认使用本地待办库）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `URSI_DATA_DIR` | `$HOME/.ursi` | 数据根目录 |
| `TODO_DB_PATH` | `$URSI_DATA_DIR/todo/todo.db` | 本地 SQLite 待办库路径（未设置 `TODO_API_URL` 时生效） |
| `TODO_API_URL` | 空 | 远程 `todo-web` 接口地址（如 `http://10.0.0.5:8090`）；设置后切换为远程模式 |
| `TODO_DEVICE` | 无 | 设备名称（`TODO_API_URL` 设置时必填，需符合 `[A-Za-z0-9][A-Za-z0-9._-]*`） |
| `TODO_QUEUE_PATH` | `$URSI_DATA_DIR/todo/cli-queue.json` | 远程不可达时的本地暂存队列路径 |

## 命令说明

### `todo done`

直接创建一个已完成（`done`）的任务：

```bash
todo done \
  --project-path /data/dev/ursi-flow \
  --title "完成 todo-cli 开发" \
  --record "实现本地/远程双模式、URI 匹配与离线队列" \
  --result "已交付并通过测试" \
  --project-name "ursi-flow"
```

参数说明：

- `--project-path <PATH>`（别名 `--path`）：必填，项目目录路径或位置 URI。
- `--title <TEXT>` / `--title-file <FILE>`：必填，任务标题（`-` 表示从 stdin 读取）。
- `--record <TEXT>` / `--record-file <FILE>`（别名 `--log` / `--log-file`）：必填，过程记录（`-` 表示从 stdin 读取）。
- `--result <TEXT>` / `--result-file <FILE>`：必填，工作结果（`-` 表示从 stdin 读取）。
- `--project-name <NAME>`：可选，项目名称。
- `--parent <ID>`：可选，父任务 ID（创建时自动按同类特例分配 `ursi-id` 子编号，如 `1a`）。
- `--pre <ID>`：可选，前置任务 ID（创建时自动按相邻延伸分配 `ursi-id` 编号，如 `2` 或 `1A`）。
- `--json <INPUT>`：可选，直接以 JSON 传入参数（支持内联 JSON、`@文件路径` 或 `-` 从 stdin 读取），适合包含大量换行、引号、反引号或 `-` 开头行等特殊字符的长文本。

#### 项目归属判定规则

1. 若提供了 `--project-name`，优先按项目名称精确匹配已有项目。
2. 未命中时，依据位置契约拼接/规范化 `--project-path` 的 URI（本地模式生成 `file:///...`，远程模式生成 `ssh://<TODO_DEVICE>/...`，已是 URI 则按规范归一化），并按项目 `path` 检索。
3. 仍未命中时，归入内置默认项目 `Unknown`（`id = "unknown"`），该内置项目在没有任何任务时于页面隐藏，出现任务后在页面显示，待用户手动判定归属。

### 离线暂存与运维命令

当配置了 `TODO_API_URL` 但远程接口无法访问时，`todo done` 仍返回成功（退出码 `0`），并将任务暂存到本地队列文件：

- `todo queue ls [--json]`：查看当前本地暂存列表。
- `todo queue push`：手动推送本地暂存队列到远程接口。
- 当本地队列非空时，后续任意一次成功访问远程接口的 `todo done` 调用之后，会自动尝试推送队列中的暂存内容。

### 查询与整理命令（本地 / 远程双模式）

- `todo ls [--project <ID_OR_NAME>] [--status <pending|in_progress|done>] [--period <today|week|month>] [--roots] [--json]`：检索任务列表（`--roots` 仅显示顶层任务并附带子任务计数）。
- `todo tree [--project <ID_OR_NAME>] [--status <pending|in_progress|done>] [--depth <N>] [--json]`：以轻量缩进树输出任务骨架（仅包含 ID、状态、标题与 `pre_id`）。
- `todo search <QUERY> [--project <ID_OR_NAME>] [--status <pending|in_progress|done>] [--limit <N>] [--json]`：基于 `bm25-search` 进行中英文加权检索，并返回 Top-K 命中及 $O(1)$ `ursi-id` 邻域。
- `todo show <TASK_ID> [--json]`：查看单条任务的完整详情（包含 `log`、`result`、`parent_id`、`pre_id` 等）。
- `todo neighbors <TASK_ID> [--json]`：基于 `ursi-id` 编号 `D[A-Z]*[a-z]?` 进行 $O(1)$ 隐含邻域查询（返回 `congeners` 与 `adjacents`）。
- `todo update <TASK_ID> [OPTIONS]`：更新任务属性与关系，支持 `--title`、`--status`、`--priority`、`--project <ID_OR_NAME|none>`、`--parent <ID|none>`、`--pre <ID|none>`、`--record`/`--record-file`、`--result`/`--result-file`、`--json <INPUT>` 与 `--json-out`（关系字段传入 `none` 表示清空）。
- `todo merge --into <TARGET_ID> <SOURCE_ID>... [--title <TEXT>] [--record <TEXT>] [--result <TEXT>] [--dry-run] [--json <INPUT>] [--json-out]`：将多个拆分过细的源任务合并到目标任务。未显式覆写时自动按条聚合 `log` 与 `result`；同时将其他任务指向源任务的 `parent_id` 与 `pre_id` 重定向至目标任务，避免断链或悬空引用。建议先使用 `--dry-run` 预览合并计划。
- `todo submit [--dry-run] [--json-out] [INPUT]`：批量执行 `ops` JSON 事务（支持 `create`、`update`、`merge`、`rm`、`$tempId` 引用替换、防环校验及 `--dry-run` 预演）。
- `todo reindex [--dry-run] [--json-out]`：在本地数据库模式下将所有存量任务按树形拓扑顺序原子重编为干净的 `ursi-id` 序列（同步更新 `parent_id` 与 `pre_id`）。
- `todo rm <TASK_ID>... [--json-out]`：删除一个或多个任务，并自动清理其他任务指向被删任务的 `parent_id`/`pre_id` 引用。
- `todo project ls [--json]`：列出全部项目。
- `todo project create --name <NAME> [--path <PATH>] [--description <TEXT>] [--json <INPUT>] [--json-out]`：新建项目。
- `todo project update <PROJECT_ID> [--name <NAME>] [--path <PATH|none>] [--description <TEXT|none>] [--json <INPUT>] [--json-out]`：更新项目信息。

### 健康检查

```bash
todo --health
```

快速检查当前配置模式（`local` / `remote`）、队列状态以及本地数据库或远程接口 `/api/health` 的连通性。
