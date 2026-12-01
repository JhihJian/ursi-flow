# 服务端接口契约

零依赖 Node 24 服务，默认监听 `0.0.0.0:8093`（`PI_WEB_PORT`），同时托管独立页面。工作台通过 `/api/pi/*` 访问，反代切掉模块前缀后就是这里的 `/api/*`。

所有响应是 `application/json; charset=utf-8` 或 `text/plain; charset=utf-8`，带 `Cache-Control: no-store`。错误信封统一为 `{ error: { code, message } }`；未命中的 `/api/*` 一律 404 JSON，不落静态兜底。

已登记 home 下的读写接口都不限制来源：服务部署在可信局域网，入口防护由前置层承担。

## 路由与 home 策略

每条路由声明 home 策略：`required`（走 realpath 校验）、`optional`（有则校验）、`none`（自己解析参数）。路由按域分组：`config/routes.ts`、`sessions/routes.ts`、`runtime/routes.ts`。`facts/` 是纯提取域，不带路由，它的唯一入口 `GET /api/sessions/:id/facts` 写在 `runtime/routes.ts`（实时投影需要运行时对象）。

### 健康检查与 home 域

| 方法与路径 | 策略 | 说明 |
| --- | --- | --- |
| `GET /api/health` | none | 状态、写策略、状态目录、home 数量；不触发 SDK 加载 |
| `GET /api/homes/defaults`、`/api/homes/check` | none | 默认位置、路径有效性 |
| `GET/POST/PATCH/DELETE /api/homes` | none | home 清单与增删改 |
| `GET /api/homes/:id` | none | home 实体（`sessionsRoot`、`capabilities`、`profileRevision`） |
| `GET /api/homes/:id/runtime-profile` | none | 运行时配置快照（模型候选、subagent、默认 cwd、目录采集时间） |

### config 域（文件级配置）

| 方法与路径 | 策略 | 说明 |
| --- | --- | --- |
| `/api/config/*` | required | settings / skills / agents / mcp / models / plugins |
| `GET /api/config/plugins/builtin` | required | 内置扩展清单（是否已安装、源文件是否可用、`heartbeatDetected` 总开关） |
| `POST /api/config/plugins/builtin/install` | required | 一键安装内置扩展到 home 的 extensions/（已安装则覆盖；`id` 必填） |
| `POST /api/config/plugins/builtin/uninstall` | required | 卸载内置扩展（清扫 .ts/.js/index 四种形态；幂等） |

### sessions 域（活会话清单）

会话列表仅依据本进程运行时与跨进程心跳合流（不再扫描 `sessions/` 目录），不 import runtime；装配、发消息在 runtime 域。

| 方法与路径 | 策略 | 说明 |
| --- | --- | --- |
| `GET /api/sessions` | none | 活跃会话集合（瘦投影，只带侧栏读的字段，见下），只读注册表；`home=` 或 `root=` 定作用域，`since=` 做未变更快路径；每条实体带 `runtimes`（本进程 + 其它进程心跳，心跳合流由服务端 12 秒定时器驱动；本进程条目的 `activity` 带正在跑的工具名、参数摘要与开始时刻，供侧栏显示「正在执行 X」与计时）与 `capabilities.occupied`（同机别的进程正开着）。响应带 `heartbeatDetected`。`state=live` 只筛「本进程装配过」的实体，存活与否看 `runtimes` |
| `GET /api/sessions/events` | none | 集合流（SSE）。连接即推 `snapshot`（整份，带 `epoch` 与 `revision`）；之后推 `upserted`（瘦投影）、`removed`（id 列表）、`meta`（`heartbeatDetected` 变化）、`heartbeat`（15 秒保活）。`home=` 或 `root=` 只收该作用域。重连不做增量补发：每次连接必推快照，客户端整份替换。同 tick 既有删除又有更新时先推 `removed` 再推 `upserted` |
| `GET /api/sessions/roots?home=` | none | 该 home 的会话根 |
| `GET /api/sessions/:id` | none | 单个实体（状态、运行态、能力、模型、队列） |
| `GET /api/sessions/:id/trajectory` | none | 轨迹文本（canonicalize 后），支持 gzip；供惰性分叉预览前文，有本地运行时以运行时为准 |
| `DELETE /api/sessions/:id` | none | 删除会话文件与实体 |

### runtime 域（TUI 终端桥接与一次性任务）

多轮交互对话直接复用原生 `pi` CLI TUI（PTY 一律经 `@ursi/resource-engine.openPty` 打开，本机 `file://` 与远程 `ssh://` 同一条路径，命令包在 `sh -lc` 登录 shell 里；有 `tmux` 时再套一层受管 `tmux` 会话），不再在 Node 进程内装配 SDK 对话运行时；一次性无头任务仍由 `session-task.ts` 驱动。启动失败以 `error` 帧回给页面并撤登记，服务进程不退出。

| 方法与路径 | 策略 | 说明 |
| --- | --- | --- |
| `GET /api/terminal/status` | none | 探测本机 `tmux` 是否可用（`{ tmuxAvailable }`） |
| `POST /api/sessions` | none | 预建一个交互式 TUI 会话：`home`（或 `homeId`）必填，可带 `cwd`、`model`、`thinkingLevel`、`title`、`initialPrompt`。分配 `sessionId`、标记界面发起并同步进活跃会话注册表，返回 `{ session }` |
| `GET /api/sessions/:id/terminal` | none | WebSocket 升级接口：建立或附着到 `pi` CLI TUI PTY（`tmux` 会话名 `pi-<id前12位>`，无 `tmux` 时回退直接 PTY）；支持查询参数 `new=1`、`home=`、`cwd=`（本机路径或 `ssh://<设备>/abs/path`，缺省取会话实体的 `cwd`）、`cols=`、`rows=`、`model=`、`thinkingLevel=`、`prompt=`。客户端发送 `{"type":"input","data":"..."}` 与 `{"type":"resize","cols":120,"rows":36}`，服务端下发 `meta`/`closed`/`error` JSON 文本帧与原始 PTY 二进制字节流 |
| `POST /api/session-tasks` | none | 一次性任务：`home`、`instruct` 必填，可带 `cwd`、`model`、`thinkingLevel`、`subagent`。返回 `{ session, task }` |
| `POST /api/sessions/:id/abort` | none | 中止运行中的一次性任务或终止受管 Web TUI 的 `tmux` 会话（外部终端会话返回 409 `external_session_protected`） |
| `POST /api/sessions/:id/evict` | none | 释放受管 Web TUI 会话（终止 `tmux` 会话、清理心跳残留并从本地运行态摘除），保留磁盘历史文件 |
| `GET /api/sessions/:id/facts` | none | 从已落盘会话文件重放 `SessionFacts` |

### facts 域（运行事实）

纯提取，没有自己的 `routes.ts`：`types.ts` 是契约，`replay.ts` 把会话文件重放成事实，实时投影在 `runtime/facts.ts`。

| 方法与路径 | 策略 | 说明 |
| --- | --- | --- |
| `GET /api/sessions/:id/facts` | none | 会话运行事实。有本地运行时返回实时投影（`source: runtime`），否则读会话文件重放（`source: file`） |

返回体就是 `facts/types.ts` 的 `SessionFacts`（前端 `web/src/views/chat/facts-api.ts` 同构）：

```json
{
  "source": "file",
  "model": {
    "initial": { "provider": "anthropic", "model": "claude-sonnet-4" },
    "current": { "provider": "openai", "model": "gpt-5" },
    "thinkingLevel": "high",
    "changes": [
      { "provider": "openai", "model": "gpt-5", "at": 1767607200000 }
    ]
  },
  "skills": {
    "listed": [{ "name": "codeindex", "location": "/home/me/.pi/agent/skills/codeindex/SKILL.md" }],
    "read": []
  },
  "mcp": {
    "servers": ["gitlab"],
    "note": "尽力推断：不含连接失败或未暴露工具的 server"
  },
  "tools": { "names": ["read", "bash"] },
  "promptSectionKeys": ["preamble", "tools", "skills", "mcp_servers", "cwd"],
  "recorded": true
}
```

`source: runtime` 时字段形状不变，只有 `model.current`、`model.thinkingLevel`、`tools.names` 由运行时覆盖。`null` 表示「会话文件里没记」；无头老文件 `recorded: false` 并带 `reason: "not_recorded"`。实体不存在 404 `session_absent`，既无本地运行时又无会话文件 409 `session_not_local`。

## 会话实体

单实体接口（`GET /api/sessions/:id` 与运行时域各接口的 `session`）给完整实体：

```ts
{
  id, identitySource: 'minted' | 'header',
  origin: { kind: 'home', homeId, homePath } | { kind: 'external', rootPath },
  kind: 'chat' | 'task' | 'cli' | 'subagent',
  persistence: 'memory' | 'file', filePath, cwd, title, firstMessage, latestMessage,
  telemetry: {
    startedAt, completedTurns, tmuxPane,
    tokens: { input, output, cacheRead, cacheWrite, total, contextTokens },
    phase:
      | { category: 'output', substate: 'thinking' | 'talking' | 'tool_calling', since, toolName?, metrics: { inputTokens, outputTps, streamingOutputTokens } }
      | { category: 'wait', substate: 'wait_tool' | 'wait_user' | 'wait_llm', since, toolName?, toolDetail?, interactionKind? }
  },
  /** 分叉链：父会话文件的绝对路径（pi 会话头 parentSession 或心跳 hint parentSessionFile）；非分叉为 null。前端由父文件名内嵌 uuid 推导 parentId。 */
  parentFile,
  disk: { size, mtime, format: 'pi', firstMessage, createdAt, updatedAt, projectKey, projectName, projectDir } | null,
  state: 'discovered' | 'loading' | 'ready' | 'running' | 'failed' | 'evicted',
  stateSince, error: { message, phase } | null,
  runtimes: [{ instanceId, origin: 'local' | 'process', host, pid, status, updatedAt, activity?: { tool?, toolDetail?, toolStartedAt?, retry?, compacting } }],
  model, queue, interactions, profileRevision,
  execution: { timeoutMs, outcome, outputLength, lastText } | null,
  capabilities: { canLoad, canTurn, canEvict, canDelete, canContinue, reason? },
}
```

集合响应带 `epoch` 与 `revision`：`since` 等于当前 revision 时返回 `notModified`；epoch 不同表示服务重启，调用方整份重取。

## 状态与错误码

| 情形 | 状态码与 code |
| --- | --- |
| 会话正在运行却要删改 | 409 `session_busy` |
| 会话正在装配 | 409 `session_loading` |
| 集合游标过期 | 200 `notModified: false` + 新 `epoch` |
| 会话文件已被外部删除 | 404 `session_absent` |
| 续接的实体不能续接（无头老文件、外部 CLI 会话等） | 409 `session_not_continuable` |
| 续接的会话还没落盘 | 409 `session_not_persisted` |
| 续接时会话文件已被外部删除 | 404 `session_not_found` |
| 续接时会话原工作目录已不存在，带 `details.cwd`，重选后带 `cwd` 重试 | 409 `cwd_missing` |
| 轨迹超过体积上限 | 413 `session_too_large` |
| 该会话没有本地运行时 | 409 `session_not_local` |

## 环境变量

| 键 | 默认 | 作用 |
| --- | --- | --- |
| `PI_WEB_HOST` / `PI_WEB_PORT` | `0.0.0.0` / `8093` | 监听地址 |
| `PI_WEB_STATE` | `$XDG_STATE_HOME/pi-web` | home 清单、模型目录缓存、界面发起记录 |
| `PI_WEB_STATIC_DIR` | `web/dist` | 独立页面产物 |
| `PI_WEB_MAX_CHATS` / `PI_WEB_CHAT_IDLE_MS` / `PI_WEB_CHAT_UI_TIMEOUT_MS` | 8 / 1800000 / 120000 | 对话上限、空闲回收、扩展 UI 兜底超时 |
| `PI_WEB_MAX_TASKS` / `PI_WEB_TASK_TIMEOUT_MS` | 4 / 600000 | 一次性任务上限与超时 |
| `PI_WEB_MAX_TEXT_BYTES` | 67108864 | 单会话预览正文体积上限 |
