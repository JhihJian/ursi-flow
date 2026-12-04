# assistant-web 实现方案（性能优先与可测试优先）

本文档为 [assistant-web](../../../apps/assistant-web/SPEC.md)、[core](../../../apps/assistant-web/core/SPEC.md) 与 [tools](../../../apps/assistant-web/tools/SPEC.md) 的次级实现方案，约定浏览器端 Worker 运行时、主线程 DOM 桥接、性能优化策略与四层可测试架构。

---

## 1. 总体架构与线程边界

```mermaid
flowchart LR
    subgraph Worker["Web Worker（零 DOM 依赖）"]
        Agent["Agent 状态机 + Loop"]
        SSE["fetch + ReadableStream SSE 解析"]
        Batch["33ms 增量合批器"]
        BridgeC["RPC Client（Promise + Abort）"]
        Agent --> SSE
        Agent --> Batch
        Agent --> BridgeC
    end

    subgraph Main["主线程（React + DOM）"]
        BridgeS["DOM 桥接器（snapshot / find / read / fill / click / scroll / wait / dispatch / presentSvg）"]
        Gallery["SVG 图形版本库（context store，按 id 归组历史版本）"]
        Mut["MutationObserver 惰性脏标记"]
        UI["助理对话 UI + 确认门禁弹窗 + 图形卡片"]
        Mut -. "标记 stale" .-> BridgeS
        BridgeS -- "新版本通知" --> Gallery
        Gallery -- "订阅同步" --> UI
    end

    BridgeC <-- "postMessage (RPC)" --> BridgeS
    Batch -- "postMessage (合批事件)" --> UI
    Agent <-- "confirm / abort" --> UI
```

- **Worker 独占计算**：`assistant-web-core` 全部代码不导入任何 `DOM`、`React` 或 `Node` API，既可跑在浏览器 Web Worker，也可在 Vitest（Node）中毫秒级直测。
- **主线程薄桥接**：主线程只负责 UI 渲染和 8 个 `tools` 原语的 DOM 执行，不运行推理循环、不做大字符串解析。

---

## 2. 极致性能策略

1. **流式事件按帧合批（默认 33ms 窗口）**
   - 模型 `text_delta` / `thinking_delta` 在 Worker 内先缓冲合并，每隔 33ms（或遇到 `toolcall` / `done` / `error` 边界立即刷新）发送一次 `delta_batch` 给主线程，避免逐 token 触发 React 重渲染。
2. **惰性脏标记，不实时重扫 DOM**
   - 主线程挂载轻量 `MutationObserver`（`childList + subtree + attributes`），回调内**只做 `dirty = true` 置位**，不做任何节点遍历。
   - 仅当收到 `snapshot` / `find` 调用时才按需扫描并生成新 `snapshotVersion`。
3. **作用域裁剪与零布局抖动**
   - 若页面存在打开的 `role="dialog"` 且 `scope` 未指定，默认只扫描该弹窗子树；否则优先按 `scope` 缩小扫描根。
   - 可见性检测优先使用浏览器原生 `el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })`（在不支持的环境下回退到轻量 `hidden` / `disabled` / 祖先 `display:none` 检查），避免 `getComputedStyle` 与 `getBoundingClientRect` 交替调用引发 Layout Thrashing。
4. **紧凑缩进文本快照 + 集合截断**
   - `snapshot` 直接输出紧凑的 YAML 风格缩进文本（如 `- button "新建卡片" [ref=r3]`），不传输冗长 JSON 对象树。
   - 同一容器下同类子节点超过上限（默认 40 项）时截断并输出 `... 还有 N 项（请用 find 检索）`，同时降低 Worker 序列化耗时与 LLM 首字延迟。
5. **零外部 LLM SDK**
   - Worker 仅依赖标准 `fetch` + `ReadableStream` + `TextDecoder({ stream: true })` 解析 OpenAI Compatible SSE 流，无额外 SDK 体积开销。

---

## 3. Worker ↔ 主线程 RPC 与状态同步细节

### 3.1 `ref` 时效性与 `STALE_REF`

- 每次 `snapshot` 或 `find` 生成递增的 `snapshotVersion` 与 `Map<string, WeakRef<Element> | Element>`。
- 调用 `read` / `fill` / `click` / `scroll` 时校验：
  1. `ref` 是否存在于当前映射表；
  2. 元素是否仍连接在文档中（`el.isConnected`）且非 `disabled`。
- 不满足时立即返回 `{ ok: false, code: 'STALE_REF', message: '...' }`，驱动 Agent 重新调用 `snapshot` 或 `find`。

### 3.2 React 受控表单 `fill` 机制

直接修改 `el.value = ...` 不会触发 React 受控组件的 `onChange`。主线程 `fill` 按控件类型走标准原生原型 setter + 事件派发：
- `<input>` / `<textarea>`：取 `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype / HTMLTextAreaElement.prototype, 'value').set` 赋值，随后依次派发 `Event('input', { bubbles: true })` 与 `Event('change', { bubbles: true })`。
- `<select>`：按 `option.value` 或 `option.textContent.trim()` 匹配选中项，使用 `HTMLSelectElement.prototype.value` setter 赋值并派发 `change`。
- `<input type="checkbox" | "radio">`：按布尔值或目标值调用 `.click()` 或设置 `.checked` 并派发 `change`。

---

## 4. 可测试优先架构（四层验收矩阵）

| 层级 | 测试目标 | 验证的 `SPEC` 条款 |
| --- | --- | --- |
| **L1 `core` 纯逻辑单测** | `Agent` 状态机、`agentLoop` 多轮工具调用、`steer` 插话、`AbortSignal` 中止、`beforeToolCall` 确认与拒绝回填、SSE 跨 chunk/UTF-8 解析 | `core/SPEC.md` 第 1–5 条 |
| **L2 `tools` DOM 适配器单测** | 9 个工具在真实受控表单与 `kb-web` 组件上的行为：紧凑快照输出、`find` 过滤、`read` 明细、React `fill` 同步、`STALE_REF` 拦截、`dispatch` 权限校验、`present_svg` 解析校验与版本链、`archiveSvgToolResults` 上下文归档 | `tools/SPEC.md` 第 1–4 条 |
| **L3 双端协议集成测试** | 通过内存 `MessageChannel` 连接 Worker RPC 与主线程桥接器，验证并发请求配对、超时、取消传播与 `delta_batch` 合批 | `core/SPEC.md` 第 3、5 条 |
| **L4 真实浏览器 E2E** | Playwright 启动 Chromium 加载宿主页面与脚本化 Mock LLM，端到端跑通“感知 → 点击新建 → 预填表单 → 确认弹窗” | `assistant-web/SPEC.md` 第 1–4 条 |
