---
parent: ../../SPEC.md
---

# 剪贴板复制

## 功能意图

`@ursi/clipboard` 提供把文本写入系统剪贴板的 `copyText`，给 fs-web、todo-web、flow-web、pi-web 等 Web 前端共用。仓库里的 Web 应用常经局域网 HTTP 打开，页面不在安全上下文，`navigator.clipboard` 是 undefined，只调异步剪贴板的实现会静默失败。过去五个应用各存一份近似实现，细节（返回值语义、失败提示、兜底方式）漂移，pi-web 的「复制会话 ID」因此复不进去。这是契约不是服务：纯浏览器函数，没有进程与存储，一个实现多个应用引用。

## 关键功能与验收

### 复制文本

`copyText(text)` 成功 resolve、失败 reject，语义与 `navigator.clipboard.writeText` 一致。安全上下文直接走异步剪贴板；否则（含安全上下文但 `navigator.clipboard` 缺失）退回一次性隐藏文本域加 `execCommand('copy')`，用完即删。`execCommand` 返回 false 时以中文错误 reject，调用方拿异常提示用户。

#### 验收

- 安全上下文且 `navigator.clipboard` 存在时调用 `writeText`，不创建文本域。
- 非安全上下文时选中文本域执行 `execCommand('copy')`，成功后页面上不留文本域。
- `execCommand` 返回 false 时 reject，文本域同样清理。
- 安全上下文但 `clipboard` 为 undefined 时走同一兜底。
- `writeText` 的拒绝原因原样抛出，不被吞掉或改写。

## 边界

- 只做「写入剪贴板」这一件事：不读剪贴板，不渲染成功提示，弹提示归调用方的界面。
- 不依赖框架与网络，主出口保持纯浏览器可用，不引入 `node:` 模块。
- jsdom 等测试环境没有 `execCommand` 与 `navigator.clipboard`，由各使用方的假件解决，包内不内置 polyfill。

## 归属

- 父级：[ursi-flow](../../SPEC.md)。
- 使用方：fs-web（工作区条目复制根路径）、todo-web（复制任务 ID 与 Markdown）、flow-web（复制运行摘要）、pi-web（会话侧栏复制 ID 与路径）。mcp-web 是 workspace 外的独立发布包，暂保留自带实现。
