---
parent: ../../SPEC.md
---

# 会话契约

## 功能意图

「活跃会话此刻在干什么、用了多少 Token」这套形状在五个文件里各写过一遍：`pi-web` 服务端与前端、`agy-web` 服务端与前端、`agent-web` 观测台。加一个字段要改五处，漏一处就是运行时静默丢字段，而 TypeScript 不会报错，因为每份副本都是自洽的。

同一个会话还会同时出现在自己的工作台与观测台里。数字写法一漂移，用户看到的就是「侧栏写 1.25M、观测台写 1.2M」这种同一份数据两种说法。

`@ursi/session-contract` 收的是这两件事：类型只有一份，集合流的合并规则只有一份，数字与阶段文案只有一份。纯函数，不碰网络与 React，前端与 Node 服务端都能引。

## 关键功能与验收

### 阶段与用量

`SessionPhase` 分 `output`（`thinking` / `talking` / `tool_calling`）与 `wait`（`wait_tool` / `wait_user` / `wait_llm`）两类，`since` 是本次阶段的起始时刻。`SessionTokens` 是累计用量，`contextTokens` 未知时为 `null`。

#### 验收

- 三个模块的服务端与前端都引用同一份定义，本地不重新定义字段。
- `output` 阶段必带 `metrics`；`wait` 阶段不带 `metrics`，可带 `toolDetail` 与 `interactionKind`。

### 集合流合并

`applyFrame(current, frame, { idOf })` 按 `revision` 合并。`snapshot` 整份替换；`upserted` 按 id 覆盖；`removed` 按 id 删；`meta` 只改 `heartbeatDetected`；`heartbeat` 只推进 `revision`。

#### 验收

- 首帧 `snapshot` 建立集合，之后增量帧在它之上合并。
- `revision` 不比当前大的帧直接丢弃，返回原对象（引用不变）：重复帧与乱序帧都不会把旧数据盖回去。
- `snapshot` 之前的增量帧返回 `null`，调用方据此忽略。
- `epoch` 变化（服务端重启）时下一帧快照整份替换，调用方不用额外处理。
- `meta` 与 `heartbeat` 不改实体集合，也不复制 Map：它们每十几秒来一次，不值得为上千条会话复制。
- 默认不修改传入的集合；`mutate: true` 时原地修改，调用方自己处理渲染感知。
- `parseFrame(raw, project)` 对非法 JSON、`null`、未知 `type` 返回 `null`，不抛异常。

### 数字与文案

#### 验收

- `formatTokenCount`：`950` → `950`，`12_400` → `12.4k`，`123_456` → `123k`，`1_250_000` → `1.25M`，`12_500_000` → `12.5M`；非法值与负数一律 `0`。
- `formatOutputTps`：`48.24` → `48.2 t/s`，`null` → `-- t/s`。
- `formatPhaseSummary` 对同一阶段在任何模块里都给同一句话。

## 边界

- 不排序、不分组、不做业务过滤：那是各列表自己的事。
- 不持有连接、不做轮询兜底：流断了怎么退，归调用方。
- 不定义实体（会话卡片）本身的字段：pi 与 agy 的卡片各有自己的投影。
- 不写结构化角标（`OUTPUT` / `WAIT` 这类分类标签）：需要的地方自己拼。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`pi-web`（前端与服务端）、`agy-web`（前端与服务端）、`agent-web`（观测台）。
