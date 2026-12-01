# agy-web 服务端接口契约

零依赖 Node 24 服务，默认监听 `0.0.0.0:8096`（`AGY_WEB_PORT`），同时托管独立页面与 WebSocket TUI 终端桥。工作台通过 `/api/agy/*` 访问，反代剥掉 `/api/agy` 前缀后对应本服务的 `/api/*`。

所有 HTTP 响应为 `application/json; charset=utf-8`（SSE 流为 `text/event-stream; charset=utf-8`），带 `Cache-Control: no-store`。错误统一为 `{ error: { code, message } }`。

## 路由总览

### 健康检查与环境信息

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 返回服务状态、`agyHome`（默认 `~/.gemini/antigravity-cli`）、`agyBin`、`tmuxAvailable`、`fsWebApi`、`remoteEnabled`、当前活跃会话数与运行中任务数 |

### 会话域（活跃会话流与历史查询）

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/config` | 读取本机 `settings.json` 与 `agy models` 可用模型列表，返回控制栏所需的 `models`、`modes`、`efforts` 与 `defaults`（支持 `?refresh=1` 强制刷新模型缓存） |
| `GET /api/usage` | 账号额度。通过 `agy -p /usage` 读取，服务端缓存 5 分钟并合并并发请求，返回 `status`、`buckets[]`（`group`、`window`、`usedPercent`、`resetsAt`）、最受限的 `weekly` 与 `session` 桶、`updatedAt`、`error`、`kind` 与 `retryAtMs`。支持 `?refresh=1` 越过缓存强制重读 |
| `GET /api/sessions` | 获取会话列表。默认只返回当前活跃会话（供 `agy-web` 侧栏与 `agent-web` 卡片消费）；支持 `?since=<revision>` 未变更快路径。远程会话的 `cwd` 与 `locationUri` 都是 `ssh://<设备>/abs/path` |
| `GET /api/sessions/events` | 活跃会话集合流（SSE）。连接即推 `snapshot`（带 `epoch`、`revision`、`sessions`），之后推 `upserted`、`removed`、`heartbeat`（15 秒保活），与 `pi-web` 集合流协议完全同构 |
| `GET /api/sessions/:id` | 获取单个会话实体详情（含 `telemetry`、`runtimes`、`brainDir`、`artifacts` 清单与最近轨迹摘要） |
| `POST /api/sessions` | 预登记或准备一个交互式 TUI 会话（可指定 `cwd`、`title`、`model`、`mode`、`effort`、`initialPrompt`），返回分配的 `session` 实体供前端打开 TUI。`cwd` 接受 `file://`、裸绝对路径与 `ssh://<设备>/abs/path` |
| `DELETE /api/sessions/:id` | 关闭该会话关联的受管 tmux 会话/窗格，清理残留心跳文件并移除本地活跃会话登记 |

### 运行时与无头任务域（`prompt()` 与 TUI 控制）

| 方法与路径 | 说明 |
| --- | --- |
| `POST /api/session-tasks` | 发起一次无头 Agent 任务（`agy --print`）：必填 `instruct`，可选 `cwd`、`model`、`effort`、`mode`、`agent`、`jsonSchema`、`timeoutMs`、`wait`。`wait: true` 时同步等待任务完成并返回最终 `answer` |
| `GET /api/session-tasks` | 列出本进程发起的无头任务记录 |
| `GET /api/session-tasks/:id` | 查询单个无头任务状态（`running \| done \| error \| cancelled`、`answer`、`structured`、`error`） |
| `POST /api/sessions/:id/abort` | 中止正在运行的无头任务或向受管 TUI 进程发送中断信号 |
| `GET /api/sessions/:id/terminal` | WebSocket 升级接口：建立或附着到该会话对应的 `agy` CLI TUI PTY（参数：`cwd`、`cols`、`rows`、`model`、`mode`、`effort`、`prompt`） |

## WebSocket 终端帧协议

`GET /api/sessions/:id/terminal?cwd=<uri>&cols=<n>&rows=<n>&model=<m>&mode=<mode>&effort=<e>`：`cwd` 原样接受前端从会话实体拿到的 `cwd`（本机路径或 `ssh://` URI），缺省取该会话实体的 `cwd`。

- **客户端 → 服务端（文本 JSON 帧）**：
  - `{"type":"input","data":"..."}`：向 `agy` TUI 写入键盘输入（单帧上限 64KiB）。
  - `{"type":"resize","cols":120,"rows":36}`：动态调整 PTY 列行尺寸并触发 `SIGWINCH`。
- **服务端 → 客户端**：
  - **二进制帧**：`agy` TUI 原始输出字节流。
  - **文本 JSON 帧**：`{"type":"meta","sessionId":"...","tmuxSession":"...","cwd":"..."}`（通知实际绑定的会话 ID 与目录 URI）、`{"type":"error","message":"..."}`、`{"type":"closed","message":"..."}`。`error` 之后服务端发 close 帧并移除该会话登记。

## 环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `AGY_WEB_HOST` / `AGY_WEB_PORT` | `0.0.0.0` / `8096` | 监听地址与端口 |
| `AGY_HOME` | `~/.gemini/antigravity-cli` | Antigravity CLI 数据目录（含 `presence/`、`conversation_summaries.db`、`brain/`） |
| `AGY_BIN` | `agy` | Antigravity CLI 可执行文件路径（在登录 shell 的 PATH 里解析） |
| `AGY_WEB_STATIC_DIR` | `web/dist` | 独立前端静态产物目录 |
| `AGY_WEB_MAX_TASKS` / `AGY_WEB_TASK_TIMEOUT_MS` | `4` / `600000` | 无头任务并发上限与默认超时（毫秒） |
