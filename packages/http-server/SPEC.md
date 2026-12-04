---
parent: ../../SPEC.md
---

# Node HTTP 小工具

## 功能意图

每个 Node 服务都从零写一遍同样的四件事：把 JSON 写进响应、把错误包成 `{ error: { code, message } }`、按上限读请求体、托管前端静态产物。`sendJson` 在仓库里有五份拷贝，静态处理器有四份，其中一份在 `stat` 与 `createReadStream` 之间留了竞态。

这些代码单个看都不值一提，问题在于它们承载的是**跨模块的接口形状**：错误体少一个字段，前端就得为每个服务写一套解析；静态处理器的缓存头不一致，用户会在某些模块上反复看到旧页面。所以收成一份。

## 关键功能与验收

### JSON 响应与错误

`sendJson(res, status, body)` 统一 `Content-Type: application/json; charset=utf-8`、`Content-Length` 与 `Cache-Control: no-store`。`sendError(res, status, code, message, details?)` 固定 `{ error: { code, message } }` 形状。

#### 验收

- `details` 为空时不写该字段，前端只需判断 `error.details` 是否存在。
- `Content-Length` 按字节算，不是按字符算：中文与 emoji 都不能截断。

### 请求体

`readBody(req, limit)` 读原始文本，超限立刻抛错。`readJsonBody(req, limit)` 在其上解 JSON。

#### 验收

- 超过上限时立刻抛错，不先读完整份再判断。
- 空体在 `readJsonBody` 里当 `{}`。
- 不是合法 JSON 时抛 `SyntaxError`，调用方按自己的错误类型回 400，包不替它决定状态码。

### 静态产物

`createStaticHandler(root, options?)` 返回 `(req, res) => Promise<void>`。

#### 验收

- 命中文件直接流式返回；目录与缺失都回退到 `index.html`（单页应用只有这一个入口）。
- 越界路径（解码后露出 `../`）回 403，不能读到根目录之外。
- 构建产物目录（默认 `assets`）带一年不可变缓存，其余 `no-cache`。
- 用 `open` 拿句柄再建流：先 `stat` 再 `createReadStream` 会在两次调用之间留下竞态。
- 响应头已发出后出错时直接销毁连接，不追加写第二个响应。
- `HEAD` 只回头不返体。

## 边界

- 不做路由、不做中间件、不做 CORS：各模块的 API 形状差得太远。
- 不定义错误码：`code` 是调用方的事。
- 不面向浏览器，也不面向 Deno 或 Bun 之外的运行时。
- 静态托管只读本机目录：要经资源引擎读远程产物的场景不在这里。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：`pi-web`、`agy-web`、`router-web`、`dae-web`、`flow-web` 的 Node 服务端。
