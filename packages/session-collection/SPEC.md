---
parent: ../../SPEC.md
---

# 会话集合流

## 功能意图

活跃会话列表在四个地方被同一套规则合并过：`pi-web` 服务端推帧、`agy-web` 服务端推帧、`pi-web` 前端消费、`agent-web` 观测台消费。四份实现的合并规则一旦漂移，会出现「同一条流在侧栏与观测台里数量不一致」这种极难定位的问题：数据本身没错，是某一处把重复帧又合并了一遍。

`@ursi/session-collection` 只保留这一份：帧的形状、`revision` 门限、`snapshot` 与增量的区别、`meta` 与 `heartbeat` 的语义。纯函数，不碰网络与 React，前端与 Node 服务端都能引。

## 关键功能与验收

### 帧合并

`applyFrame(current, frame, { idOf })` 按 `revision` 合并。`snapshot` 整份替换；`upserted` 按 id 覆盖；`removed` 按 id 删；`meta` 只改 `heartbeatDetected`；`heartbeat` 只推进 `revision`。

#### 验收

- 首帧 `snapshot` 建立集合，之后增量帧在它之上合并。
- `revision` 不比当前大的帧直接丢弃，返回原对象（引用不变）：重复帧与乱序帧都不会把旧数据盖回去。
- `snapshot` 之前的增量帧返回 `null`，调用方据此忽略。
- `epoch` 变化（服务端重启）时下一帧快照整份替换，调用方不用额外处理。
- `meta` 与 `heartbeat` 不改实体集合，也不复制 Map：它们每十几秒来一次，不值得为上千条会话复制。
- 默认不修改传入的集合；`mutate: true` 时原地修改，调用方自己处理渲染感知。

### 帧解析

`parseFrame(raw, project)` 只认已知形状，实体投影交给调用方。

#### 验收

- 非法 JSON、`null`、未知 `type` 一律返回 `null`，不抛异常。
- `sessions` 不是数组时按空数组处理。
- `heartbeatDetected` 只在严格等于 `true` 时为真。

## 边界

- 不排序、不分组、不做业务过滤：那是各列表自己的事。
- 不持有连接、不做轮询兜底：流断了怎么退，归调用方。
- 不认识 `reason` 这类服务端附加字段：调用方在自己的帧类型上扩展。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`pi-web`（前端与服务端）、`agy-web`（服务端）、`agent-web`（观测台）。
