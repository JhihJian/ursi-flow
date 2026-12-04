---
parent: ../../SPEC.md
---

# 终端通道契约

## 功能意图

浏览器里的终端面板与 PTY 宿主之间已经存在一条稳定的事实上的协议：二进制帧是 PTY 原始输出，文本帧是 JSON 控制事件。三处实现各写了一遍同一份帧格式（`tmux-web` 的 Rust 服务、`pi-web` 与 `agy-web` 的 Node 服务），一侧改了字段另一侧不会报错，只会在运行时静默丢帧。`@ursi/terminal-channel` 把这条协议固定下来：只有类型与纯函数，没有 WebSocket、没有 xterm、没有 Node 与 DOM。前端与 Node 服务端引同一份，Rust 侧按同一份 schema 手写解析，靠包内测试向量对齐。

这是契约不是服务：没有进程、没有存储、没有连接管理。

## 关键功能与验收

### 帧格式

一条通道对应一个 WebSocket。

- 客户端发往宿主只有两类控制帧：`{type:'input', data}` 与 `{type:'resize', cols, rows}`。
- 宿主发往客户端：二进制帧是 PTY 原始输出，不经 JSON 也不解码；文本帧是 `meta`（会话身份与工作目录）、`error` 与 `closed`。
- 输出走二进制、控制走 JSON，因为输出是高频热路，任何包装都是白付的编解码与拷贝。

#### 验收

- `parseControlFrame` 只接受 `input` 与 `resize`，其余形状返回 `null`。
- `parseEventFrame` 只接受 `meta`、`error`、`closed`，其余形状返回 `null`。
- 两个解析函数遇到非法 JSON、`null`、数组、缺字段时都返回 `null`，不抛异常。
- `meta` 缺 `tmuxSession` 与 `cwd` 时补 `null` 与空串，调用方不必自己兜底。

### 尺寸与分片

尺寸统一夹到 `[2, 500]` 并取整，非有限值退回调用方给的 fallback。输入按 `MAX_INPUT_CHUNK` 切片，空串不产帧。

#### 验收

- `clampDimension(0, 80)` 是 `2`，`clampDimension(9999, 24)` 是 `500`，`NaN` 退回 fallback。
- `normalizeSize` 只夹调用方给了的项，缺项原样取 fallback。
- `inputFrames('')` 是空数组；超长输入切成多帧，除末帧外每帧都是 `MAX_INPUT_CHUNK`。

## 边界

- 不持有连接、不做重连、不做心跳：连接生命周期归调用方。
- 不定义会话身份、工作目录语义：`meta` 里带什么由宿主决定。
- 不含任何 xterm 依赖与样式，浏览器与 Node 都能直接引。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`tmux-web`（Rust 服务按同一 schema 手写解析）、`pi-web` 与 `agy-web` 的 Node PTY 宿主与浏览器终端层。
