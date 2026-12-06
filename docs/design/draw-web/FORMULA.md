---
parent: ../../../apps/draw-web/SPEC.md
references:
  - ../../../apps/draw-web/SPEC.md
  - ../../../apps/draw-web/README.md
  - ../../../apps/draw-web/server/HTTP.md
---

# draw-web LaTeX 数学公式实现方案

本文档对应 [draw-web 模块规格](../../../apps/draw-web/SPEC.md) 第 5 节「LaTeX 数学公式」，定义浏览器端纯矢量公式编译、弹窗交互、画布适配、工程边界防御以及验收条款到自动化测试的映射。

---

## 一、设计原则与零侵入边界

1. **零画布引擎侵入**：不修改 `@excalidraw/excalidraw` 内部代码。公式在画布中以标准 `image` 元素加上 `customData.latex` 承载。
2. **零服务端与外壳契约侵入**：不修改 `apps/draw-web/server/` 任何接口与 SQLite 表结构，公式图形数据（`files`）与公式源码（`elements[i].customData.latex`）随现有整块场景 JSON 一并持久化。`apps/draw-web/web/src/module.tsx` 的 `WorkspaceModule` 契约以及 `store.ts` / `api.ts` 的单通道防抖保存队列保持不变。
3. **严格三层解耦**：
   - **LaTeX 编译器层**（`latex-svg.ts` + `latex-mathjax.ts`）：零 `@excalidraw/*`、零 `react` / `react-dom` / `@ursi/*`、零浏览器全局 `window` / `document` 依赖，基于 `liteAdaptor()` 可在 Node 测试环境与浏览器同构运行。
   - **公式编辑弹窗 UI 层**（`formula-dialog.tsx`）：基于 `@ursi/sidebar` 的 `Dialog`，只接收纯状态与回调 props，不依赖画布实例，也不直接导入编译器或 `mathjax-full`。
   - **Excalidraw 适配与画布接线层**（`formula-adapter.ts` + `canvas.tsx` + `module.css`）：负责顶栏入口、捕获阶段双击拦截、旋转命中检测、文件注册与原地更新，并在提交时串联编译器与适配器。

---

## 二、分层架构与核心流转

### 1. 模块依赖与三层边界

```mermaid
flowchart LR
  subgraph UI["UI 弹窗层（零画布 / 零编译器依赖）"]
    Dialog["formula-dialog.tsx<br/>FormulaDialog"]
  end
  subgraph Adapter["Excalidraw 适配层（纯 TS 函数）"]
    FA["formula-adapter.ts<br/>hitTest / insert / update"]
  end
  subgraph Compiler["LaTeX 编译层（零 DOM / 零 React / 零 Excalidraw）"]
    LS["latex-svg.ts<br/>compileLatexToSvg"]
    LM["latex-mathjax.ts<br/>lazy mathjax-full chunk"]
    LS -. "dynamic import()" .-> LM
  end
  subgraph Canvas["画布接线层"]
    C["canvas.tsx<br/>ExcalidrawCanvas"]
  end

  C --> Dialog
  C --> FA
  C --> LS
```

### 2. 插入与双击编辑时序

```mermaid
sequenceDiagram
  actor User as 用户
  participant Canvas as canvas.tsx
  participant Dialog as FormulaDialog
  participant Compiler as latex-svg.ts
  participant MathJax as latex-mathjax.ts
  participant Adapter as formula-adapter.ts
  participant API as excalidrawAPI

  rect rgb(246, 246, 245)
    Note over User,API: 流程 A：新建公式（首次触发时懒加载引擎）
    User->>Canvas: 点击顶栏「插入公式」
    Canvas->>Dialog: open=true, mode="create", initialLatex=""
    User->>Dialog: 输入 LaTeX 并确认提交
    Dialog->>Canvas: onSubmit(latex)
    Canvas->>Compiler: compileLatexToSvg(latex)
    Compiler->>MathJax: 首次动态 import('./latex-mathjax.ts')
    MathJax-->>Compiler: 纯路径 SVG + 原始尺寸
    Compiler-->>Canvas: CompiledFormulaSvg (Base64 DataURL + px 宽高)
    Canvas->>Adapter: insertFormulaElement(api, payload)
    Adapter->>API: addFiles([BinaryFileData])
    Adapter->>API: updateScene(新增含 customData.latex 的 image 元素)
    Canvas-->>Dialog: resolve，关闭弹窗
  end

  rect rgb(246, 246, 245)
    Note over User,API: 流程 B：双击已有公式与原地更新
    User->>Canvas: 双击画布坐标
    Canvas->>Adapter: 捕获阶段校验选区或 hitTestFormulaElement
    Adapter-->>Canvas: 命中 FormulaImageElement
    Canvas->>Canvas: preventDefault() + stopPropagation() 拦截图片裁剪
    Canvas->>Dialog: open=true, mode="edit", initialLatex=element.customData.latex
    User->>Dialog: 修改源码并提交
    Dialog->>Canvas: onSubmit(nextLatex)
    Canvas->>Compiler: compileLatexToSvg(nextLatex)
    Compiler-->>Canvas: CompiledFormulaSvg
    Canvas->>Adapter: updateFormulaElement(api, elementId, payload)
    Adapter->>API: addFiles([新 BinaryFileData])
    Adapter->>API: newElementWith 原地替换并 updateScene
    Canvas-->>Dialog: resolve，关闭弹窗
  end
```

---

## 三、模块接口契约

### 1. `apps/draw-web/web/src/latex-mathjax.ts`（懒加载运行时）

仅由 `latex-svg.ts` 通过动态 `import('./latex-mathjax.ts')` 加载，不从包入口静态导出，使 Vite 将 `mathjax-full` 单独拆分为异步产物分块。

- 静态引入 `mathjax-full@3.2.2` 的 CommonJS 入口（`mathjax-full/js/{mathjax,input/tex,output/svg,adaptors/liteAdaptor,handlers/html,input/tex/AllPackages}.js`）。
- 初始化单例 `liteAdaptor()`、`RegisterHTMLHandler(adaptor)`、排除 `'noundefined'` 与 `'noerrors'` 的 `TeX`（配置 `formatError` 直接抛出原始错误）以及 `SVG({ fontCache: 'none' })`。
- 导出单一函数：

```ts
export interface RenderedSvgNode {
  svg: string
  rawWidth: string
  rawHeight: string
  viewBox: string
}

export function renderTexToSvgNode(latex: string, display: boolean): RenderedSvgNode
```

### 2. `apps/draw-web/web/src/latex-svg.ts`（纯 LaTeX 转 SVG 编译器）

严禁导入 `@excalidraw/*`、`react`、`react-dom`、`@ursi/*`，严禁直接引用 `window` 或 `document`。

```ts
export type LatexCompileErrorCode = 'EMPTY_LATEX' | 'SYNTAX_ERROR' | 'INVALID_SVG_OUTPUT'

export class LatexCompileError extends Error {
  readonly code: LatexCompileErrorCode
  constructor(code: LatexCompileErrorCode, message: string, options?: ErrorOptions)
}

export interface CompileLatexOptions {
  /** 块级公式模式，默认 true */
  display?: boolean
  /** 1ex 换算为 px 的系数，默认 12 */
  exToPx?: number
  /** 前景色，默认 '#1e1e1e' */
  color?: string
}

export interface CompiledFormulaSvg {
  /** 规范化后的原始 LaTeX 源码（trim 后保留内部格式） */
  latex: string
  /** 含明确 px 宽高、xmlns 与 color 的纯路径 SVG 文本 */
  svg: string
  /** `data:image/svg+xml;base64,...` 编码的 DataURL */
  dataUrl: string
  /** 换算后的画布固有宽度（px，>= 1） */
  width: number
  /** 换算后的画布固有高度（px，>= 1） */
  height: number
  mimeType: 'image/svg+xml'
}

export async function compileLatexToSvg(
  latex: string,
  options?: CompileLatexOptions,
): Promise<CompiledFormulaSvg>
```

### 3. `apps/draw-web/web/src/formula-dialog.tsx`（公式编辑弹窗）

严禁导入 `@excalidraw/*`、`mathjax-full` 或 `./latex-svg.ts`。复用 `@ursi/sidebar` 的 `Dialog`（`width={460}`，根容器挂 `.draw-formula-dialog`）。

```ts
export type FormulaDialogMode = 'create' | 'edit'

export interface FormulaDialogProps {
  open: boolean
  mode: FormulaDialogMode
  initialLatex: string
  onSubmit: (latex: string) => Promise<void> | void
  onClose: () => void
}

export function FormulaDialog(props: FormulaDialogProps): JSX.Element
```

交互规则：

- 标题随模式切换为「插入 LaTeX 公式」或「编辑 LaTeX 公式」。
- 每次 `open` 由 `false` 变为 `true`，或开启期间 `initialLatex` / `mode` 变化时，重置草稿为 `initialLatex`、清空错误提示、重置提交态并聚焦多行输入框（`aria-label="LaTeX 公式"`）。
- `Enter` 正常换行以支持矩阵等多行公式，`Cmd/Ctrl + Enter` 触发提交，`Esc` 与「取消」关闭弹窗。
- 提交过程中禁用输入与重复提交，主按钮显示「编译中…」。

### 4. `apps/draw-web/web/src/formula-adapter.ts`（Excalidraw 公式适配层）

只依赖 `@excalidraw/excalidraw` 公开类型/工具函数（`convertToExcalidrawElements`、`newElementWith`、`CaptureUpdateAction`）与结构兼容的 `FormulaSvgPayload`。

```ts
export interface FormulaSvgPayload {
  latex: string
  dataUrl: string
  width: number
  height: number
  mimeType: 'image/svg+xml'
}

export type FormulaImageElement = ExcalidrawImageElement & {
  customData: { latex: string; [key: string]: unknown }
}

export function isFormulaElement(
  element: ExcalidrawElement | null | undefined,
): element is FormulaImageElement

export function getFormulaLatex(
  element: ExcalidrawElement | null | undefined,
): string | null

export function isPointInRotatedElementBox(
  sceneX: number,
  sceneY: number,
  element: Pick<ExcalidrawElement, 'x' | 'y' | 'width' | 'height' | 'angle'>,
  padding?: number,
): boolean

export function hitTestFormulaElement(
  sceneX: number,
  sceneY: number,
  elements: readonly ExcalidrawElement[],
): FormulaImageElement | null

export function computeViewportCenterPosition(
  appState: Pick<AppState, 'scrollX' | 'scrollY' | 'width' | 'height' | 'zoom'>,
  width: number,
  height: number,
): { x: number; y: number }

export function createFormulaFileData(
  payload: FormulaSvgPayload,
  id?: FileId,
): BinaryFileData

export function insertFormulaElement(
  api: Pick<
    ExcalidrawImperativeAPI,
    'addFiles' | 'updateScene' | 'getSceneElementsIncludingDeleted' | 'getAppState'
  >,
  payload: FormulaSvgPayload,
): FormulaImageElement | null

export function updateFormulaElement(
  api: Pick<
    ExcalidrawImperativeAPI,
    'addFiles' | 'updateScene' | 'getSceneElementsIncludingDeleted'
  >,
  elementId: string,
  payload: FormulaSvgPayload,
): boolean
```

### 5. `apps/draw-web/web/src/canvas.tsx` 与 `apps/draw-web/web/src/module.css`

- `canvas.tsx` 通过 `excalidrawAPI` 获取编辑器实例，维护 `FormulaEditorState`（`'create' | 'edit' | null`）。
- `renderTopRightUI` 在非只读模式（`!appState.viewModeEnabled`）渲染 `<button type="button" className="draw-formula-btn">插入公式</button>`，点击仅打开弹窗，不预加载编译器。
- `<div className="draw-canvas">` 上绑定 `onDoubleClickCapture`，命中公式元素时立即拦截冒泡防止进入 Excalidraw 内置图片裁剪模式。
- `module.css` 在 `.draw-app .draw-formula-btn` 样式之外，为挂载在 `document.body` Portal 内的 `.draw-formula-dialog` 显式声明 `--draw-bg`、`--draw-line`、`--draw-ink`、`--draw-dim`、`--draw-muted`、`--draw-mono`（均带 `--ws-*` 回退值），确保弹窗表单与错误提示在独立入口与外壳下样式一致。

---

## 四、工程健壮性与关键边界设计

1. **按需懒加载、并发共享与失败重试**
   - `latex-svg.ts` 在校验 `latex.trim() === ''` 失败时直接抛出 `LatexCompileError('EMPTY_LATEX', ...)`，完全不触碰 `import('./latex-mathjax.ts')`。
   - 模块级缓存 `let runtimePromise: Promise<MathJaxRuntime> | null = null`：并发首次调用共享同一个动态导入 Promise，避免重复初始化。若加载失败（例如网络波动或 chunk 丢失），在 `.catch` 中将 `runtimePromise` 重置为 `null`，保证后续调用可以重试恢复。

2. **Excalidraw Base64 SVG 强约束**
   - Excalidraw v0.18.1 的 `addFiles`（内部 `addMissingFiles`）在处理 `mimeType === 'image/svg+xml'` 时会对 DataURL 逗号后的内容直接调用 `atob(...)` 并经 `DOMParser` 执行 `normalizeSVG`。使用 UTF-8 URL 编码（`charset=utf-8,...`）会触发 `InvalidCharacterError`。
   - 编译器统一采用纯跨端 Web API（`TextEncoder` + 分块 `String.fromCharCode` + `btoa`，不依赖 Node `Buffer`）编码为 `data:image/svg+xml;base64,...`，并确保根 `<svg>` 具备 `xmlns="http://www.w3.org/2000/svg"`、明确数值 `width`/`height` 与 `viewBox`。

3. **严格语法报错与纯路径离线守卫**
   - `mathjax-full` 默认 `AllPackages` 含 `'noundefined'`（将未知命令静默渲染为红色 `<mtext>`）与 `'noerrors'`（将语法错误静默渲染为黄色 `<merror>`），且默认不抛出异常。运行时通过排除这两个包并设置 `formatError: (_jax, err) => { throw err }` 强制抛错，并在 `latex-svg.ts` 中兼容提取 `Error` 与普通错误对象的 `message` 字段以保留 MathJax 的具体语法错误文本。
   - 编译完成后执行多层 SVG 输出守卫（不合法均抛出 `INVALID_SVG_OUTPUT`，`data-mml-node="merror"` 则转为 `SYNTAX_ERROR`）：
     - 拒绝 `<use>` 引用与非空 `<defs>`（允许空 `<defs/>` 或 `<defs></defs>`），同时允许标准 `xmlns` / `xmlns:*` 命名空间声明。
     - 拒绝危险标签（`<a\b`、`<script>`、`<foreignObject>`、`<iframe>`、`<image>`、`<feImage>`）与危险属性（`href`、`xlink:href`、`src`、`xml:base` 及 `on*` 事件属性）。
     - 拒绝 CSS 外部或可执行资源语法（`url(...)`、`image-set(...)`、`-webkit-image-set(...)`、`expression(...)`、`@import`），并在二次检查前先解码 HTML 字符引用（十进制/十六进制数字引用及常用命名实体）与剥离 CSS 注释（`/*...*/`）、换行续行及 CSS 十六进制/字符转义（防 `\75rl(...)`、`u/**/rl`、`&#117;rl` 等混淆绕过）。
     - 执行结构化 XML 良构性校验：要求根标签为 `<svg>` 且标签闭合完整、单标签内无重复属性、禁用 `<!` / `<?` 指令与未闭合注释，并逐属性校验引号配对及值内不含 `<`，拦截 `liteAdaptor` 序列化 `style="..."` 等属性时未转义引号导致的属性注入或畸形 XML。

4. **`ex` 到 `px` 换算与浅色前景色**
   - MathJax 默认使用 `ex` 单位与 `currentColor`。编译器将 `ex`（及 `em` 按 `2 * exToPx`）按默认 `1ex = 12px` 换算为明确像素数值（保留两位小数，最小夹取 `1px`），缺失宽高时从 `viewBox` 宽高推算，并在根 `<svg>` 上写入显式 `color="#1e1e1e"`，保证画布缩放、PNG 光栅化与 SVG 导出的视觉确定性。

5. **双击捕获拦截与透明图形遮挡规则**
   - Excalidraw 在选中单个 `image` 元素双击时会默认进入图片裁剪（`startImageCropping`）。`canvas.tsx` 在捕获阶段 `onDoubleClickCapture` 执行五重守卫：API 就绪、事件目标为 `.excalidraw__canvas`（不误伤工具栏）、非 `viewModeEnabled`、当前激活工具为 `'selection'`、视口坐标通过 `viewportCoordsToSceneCoords` 换算为场景坐标。
   - 命中规则优先对齐单选态：若 `selectedElementIds` 仅选中唯一公式元素，使用 `selectionTolerance = 10 / zoomValue` 作为 `isPointInRotatedElementBox` 的 `padding` 扩展旋转包围盒，与 Excalidraw 的 `10px` 选中命中阈值对齐，点落入该区域内即直接判定命中。否则 `hitTestFormulaElement` 自顶向下遍历可见元素，跳过 `isDeleted`、`locked`、`frame`、`magicframe`、无遮挡线条图形（`line`、`arrow`、`freedraw`）以及透明背景的闭合形状（`backgroundColor === 'transparent'` 的 `rectangle`/`diamond`/`ellipse`），仅实心填充形状及 `image`/`text`/`embeddable`/`iframe` 视为遮挡层。点坐标绕元素中心逆向旋转 `-el.angle` 后检验矩形范围，命中即调用 `event.preventDefault()` 与 `event.stopPropagation()`。

6. **异步竞态与会话隔离**
   - `FormulaDialog` 内部持有单调递增的 `sessionTokenRef`（在打开、重置、关闭时递增）。异步 `onSubmit` 回调返回后只有当 token 仍与发起时一致，才更新 `submitting` 与 `error` 状态，防止关闭并迅速重开弹窗后被旧请求污染。
   - `canvas.tsx` 同样持有 `requestToken` 与 `mountedRef`：若编译等待期间用户切换画布导致组件卸载、或关闭/重开了另一轮编辑，丢弃过期编译结果，避免错写目标画布。编辑提交时若原元素已被删除，`updateFormulaElement` 返回 `false` 且不写入孤立文件。

---

## 五、验收条款到测试用例映射

下表将 [draw-web 模块规格](../../../apps/draw-web/SPEC.md) 第 5 节的业务验收条款映射为具体自动化测试：

| 规格验收意图 | 测试文件 | 核心验证用例与断言 |
| --- | --- | --- |
| 渲染为纯矢量轮廓且无外部请求 | `latex-svg.test.ts`<br>`formula.regression.test.tsx` | 编译常见方程、分式、矩阵、积分、希腊字母及 `cases`/中文/`\xrightarrow`/`\mathbb`/含引号与 XML 特殊字符的 `\text` 公式，断言输出含 `<path`、无 `<use`、无非空 `<defs>`、带 `xmlns` 与正数 `px` 宽高且通过 `DOMParser` 与 Base64 UTF-8 无损往返；拦截 `<a\b`/`<script>`/`<foreignObject>`/`<iframe>`/`<image>`/`<feImage>`、`href`/`xlink:href`/`src`/`xml:base`/`on*`、CSS `url(...)`/`image-set(...)`/`-webkit-image-set(...)`/`expression(...)`/`@import`（含 CSS 十六进制转义 `\75rl(...)`、CSS 注释 `u/**/rl` 与 HTML 字符引用绕过，回归 Bug 2）及 `style="..."` 未转义引号等畸形 XML 属性 |
| 空白或非法语法错误提示且不插入损坏元素 | `latex-svg.test.ts`<br>`formula-dialog.test.tsx`<br>`canvas.formula.test.tsx`<br>`formula.regression.test.tsx` | 编译器对空串抛出 `EMPTY_LATEX`、对 `\invalidcmd`/`{unclosed`/`\frac{1}{`/`\left(` 抛出 `SYNTAX_ERROR` 并保留 MathJax `TexError` 具体错误原因（回归 Bug 1）；弹窗展示 `role="alert"` 错误文案并保留用户输入草稿；画布层断言 `addFiles` 与 `updateScene` 未被调用 |
| 按需懒加载与并发共享/失败重试 | `latex-svg.test.ts`<br>`canvas.formula.test.tsx` | 仅导入编译器、传入空串报错、挂载画布或仅点击打开弹窗时均不加载 `latex-mathjax.ts`；并发首次编译只触发一次运行时加载；首次加载失败后重置缓存并可重试成功 |
| 顶栏入口插入公式与源码随场景持久化 | `formula-adapter.test.ts`<br>`canvas.formula.test.tsx` | 非只读模式下渲染「插入公式」按钮，只读模式隐藏；插入后写入 `type: 'image'`、`status: 'saved'`、`customData.latex` 并注册文件；经 `serializeAsJSON(..., 'local')` 与 `restore` 往返后源码与矢量文件完整保留 |
| 双击命中拦截、透明框穿透与原地更新 | `formula-adapter.test.ts`<br>`canvas.formula.test.tsx`<br>`formula.regression.test.tsx` | 覆盖未旋转、旋转角度、镜像翻转（`scale: [-1, 1]`）、`locked` 锁定跳过、`frame` 内、透明背景框内、单选 `10px` 选中边界容差双击拦截（回归 Bug 3）及实心图形遮挡场景；命中时拦截冒泡阻止裁剪并回填源码；更新后保留 `id`/`x`/`y`/`angle`/`scale`/`groupIds`，更新 `fileId`/`width`/`height`/`customData.latex` 并递增 `version` |
| PNG / SVG 导出兼容与异步竞态防御 | `formula-adapter.test.ts`<br>`formula-dialog.test.tsx`<br>`canvas.formula.test.tsx`<br>`formula.regression.test.tsx` | 调用 `exportToSvg` 验证复杂公式与常规公式导出 SVG 均包含 `<image href="data:image/svg+xml;base64,...">` 且符合 Excalidraw SVG 管线；关闭/重开弹窗或切换画布后旧异步编译结果被丢弃不污染新会话；静态正则断言编译器零 Excalidraw/React/DOM 依赖、弹窗零 Excalidraw/MathJax 依赖 |
