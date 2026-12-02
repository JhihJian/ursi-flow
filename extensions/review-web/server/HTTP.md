# review-web 接口

只读、无鉴权，前提是可信内网。同一个进程既托管页面也提供同源 `/api`，默认监听 `0.0.0.0:8097`。

接口全是 `GET`，返回 `application/json`（`/trajectory/range` 返回 `application/octet-stream`）；页面被别的站点引用时没有 CORS 头，跨源调用要在自己的服务端转发。字段的计算口径见 [SPEC.md](../SPEC.md) 与 [AGY-ADAPTER.md](../../../docs/design/review-web/AGY-ADAPTER.md)。

## 约定

- `tz`：IANA 时区名，默认 `Asia/Shanghai`。所有调用要用同一个值，否则日期分桶对不上。
- `day`：`YYYY-MM-DD`。
- 错误：`{ "error": "...", "code": "not_found" | "bad_request" | "internal" }`，状态码与 `code` 对应。

## 接口

| 路径 | 用途 |
| --- | --- |
| `GET /api/health` | 进程存活，返回 `ok` |
| `GET /api/days?tz=` | 有会话活动的日期与当天会话数（聚合 `pi` 与 `agy`） |
| `GET /api/sessions?day=&tz=` | 该日会话摘要，按末次活动降序 |
| `GET /api/sessions/{id}?day=&tz=&only=` | 单个会话正文，带 `turnCount`、`replyCount` 与 `contentChars` |
| `GET /api/sessions/{id}/trajectory/index` | 轨迹索引（`{ sessionId, agent, revision, len, lines[], turns[] }`），按 `(agent, size, mtime)` 缓存 32 条 |
| `GET /api/sessions/{id}/trajectory/range?start=&end=` | 轨迹原始字节 `[start, end)`，`application/octet-stream`，`start >= len` 返回 416 |

### 日期

`{ day, sessions }`，`day` 升序。跨日的会话在它跨过的每一天都计数一次。

### 会话摘要（通用中间模型）

`SessionSummary`：

| 字段 | 含义 |
| --- | --- |
| `id`、`agent` | 会话 id 与来源 Agent（`"pi"` \| `"agy"`） |
| `workspace`、`parentId`、`title` | 工作区位置 URI、父会话 id（fork/subagent）、会话标题 |
| `startedAt`、`lastActivityAt` | 首末活动时间，epoch 毫秒 |
| `firstPrompt` | 首条 prompt 压成一行截到 200 字符，没有则为 null |
| `contentChars` | `prompts` 与 `replies` 的字符总数，等于正文规模 |
| `turnCount`、`replyCount` | 提问与回复条数 |
| `llm` | `{ requests, sampled, avgContextTokens, totalTokens, avgDurationMs, totalCostUsd }`（未采样或 Agent 未记录的指标为 `null`） |

### 会话正文

在通用元数据与 `llm` 之上加按轮次对齐的 `turns[]`（每轮 `{ prompt, replies[] }`），另有 `turnCount`、`replyCount`（回复条数）与 `contentChars`。

`only=user` 清空每轮的 `replies[]` 只留 `prompt`，上面三个计数不变；`only=all` 或不传返回全部，其它值返回 400。

## 例子

```sh
curl 'http://127.0.0.1:8097/api/days'
curl 'http://127.0.0.1:8097/api/sessions?day=2026-11-24'
curl 'http://127.0.0.1:8097/api/sessions/<id>?day=2026-11-24&only=user'
```
