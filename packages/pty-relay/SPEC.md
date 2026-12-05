---
parent: ../../SPEC.md
references:
  - ../../../packages/terminal-channel/SPEC.md
---

# PTY 中继

## 功能意图

`pi-web` 与 `agy-web` 各自在 Node 进程里把一条 PTY 接到一条 WebSocket 上。两份实现里真正与 pi、agy 无关的部分是一样的：RFC 6455 握手与帧编解码、升级请求校验、控制帧路由（输入分片、尺寸夹取）、PTY 输出的二进制下发、页面断开与进程退出时的清理顺序。这部分各写一遍的代价不是行数，而是修复漂移：一侧补了 ping/pong，另一侧没有；一侧在断开时先关 PTY 再回帧，另一侧顺序相反。

`@ursi/pty-relay` 把这段骨架收成一份。**启动命令怎么拼、会话身份叫什么、退出后要清什么，全部由调用方决定**：那正是各 Agent 不可共享的业务。

## 关键功能与验收

### 中继骨架

`createPtyRelay(pathPattern, { engine, hooks })` 返回的函数直接接到 `server.on('upgrade')`。`pathPattern` 只有一个捕获组，就是会话标识。

#### 验收

- 路径不匹配或缺少 `Sec-WebSocket-Key` 时回 `400` 并断开，不进入 `launch`。
- `launch` 抛错时把错误文案以 `error` 帧回给页面再断开，服务进程不退出。
- `launch` 可以 `await`（例如解析远程 home 要走一次 ssh）；期间对端断开时不再开 PTY。
- PTY 起好之前页面就断开的，拿到句柄后立即关闭，不登记运行态。

### 帧路由

客户端只发 JSON 控制帧，服务端只发二进制输出与 JSON 事件。帧格式见终端通道契约。

#### 验收

- `input` 帧超过 64 KiB 直接丢弃，不写入 PTY。
- `resize` 帧夹到 `[2, 500]` 后再调 `handle.resize`。
- `ping` 帧回 `pong`，`close` 帧断开并关闭 PTY。
- 不识别的帧类型与非法 JSON 一律忽略，连接继续。

### 生命周期回调

`onOpen` 拿到句柄，`onExit` 表示页面还在看，`onDetachedExit` 表示页面早已断开，`onError` 与 `onDetach` 各自独立。

#### 验收

- 页面先断、PTY 后退出时走 `onDetachedExit`，不走 `onExit`。
- `onDetach` 在页面断开时只触发一次；服务端因 PTY 正常退出主动关闭 WebSocket 时不算页面断开。
- `launch` 等待期间页面断开时，不启动 PTY；若已经算出业务上下文，仍按页面断开回调一次。
- `launch` 算出的业务上下文（`data`）原样出现在其余所有回调里。

### 帧编解码

`encodeWsFrame` / `encodeWsText` / `encodeWsBinary` / `decodeWsFrames` 是 RFC 6455 的最小实现：只处理文本、二进制、关闭与 ping/pong，不做扩展与压缩。

#### 验收

- 长度分三档编码（`<126`、`<65536`、更大），服务端帧不带掩码。
- 增量解码：不完整的帧留在 `remainder`，补齐后再解。
- 单帧超过 16 MiB 时丢弃剩余字节，让连接自然断掉。

## 边界

- 不引 `ws` 库：只需要握手与四种帧类型，子协议与扩展协商都用不上。
- 不定义会话身份、不持有运行态：`sessionId` 只从路径里取出并原样传递。
- 不拼启动命令、不做鉴权：那是各模块的业务。
- 只面向 Node 与 `@ursi/resource-engine` 的 `openPty`，不面向浏览器。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`pi-web` 与 `agy-web` 的 Node 服务端。
- 协议：[终端通道契约](../terminal-channel/SPEC.md)。
