# 助理可操作页面规范

本文是 assistant-web 感知与操作工具（`snapshot`、`find`、`read`、`fill`、`click`、`wait` 等）对宿主页面的要求。目标读者是各模块页面的开发与改造者：页面按本文改造后，助理无需页面提供任何专门接口，即可完成「感知 → 检索 → 读取 → 填写 → 触发」闭环。

设计依据见 [assistant-web 规格](../../../apps/assistant-web/SPEC.md) 与 [tools 规格](../../../apps/assistant-web/tools/SPEC.md)，感知层的实现细节见 [实现方案](../../../docs/design/assistant-web/IMPLEMENTATION.md)。

---

## 感知模型

助理不读取页面源码，不执行脚本，只依赖两样东西：

1. **无障碍语义**：元素的角色（role）、可访问名称（accessible name）与状态属性。assistant-web 自己维护一张角色表，不依赖浏览器完整 ACC tree。
2. **受控 DOM 值**：输入控件的当前值，通过原型 setter 与事件同步读取和写入。

页面做到什么程度，助理就能做到什么程度。语义缺失的页面对助理而言是不可见的。

---

## P0 语义可用性（不满足则助理无法工作）

### 1. 可交互元素必须有语义角色

助理只为识别出角色的元素分配引用（ref）。原生标签自带角色，自定义组件必须显式声明：

```html
<!-- 好：原生 button，角色 button -->
<button type="button">提交</button>

<!-- 好：div 实现的按钮必须补 role -->
<div role="button" tabindex="0">提交</div>

<!-- 坏：无 role 的 div/span，snapshot 中不存在，助理无法引用 -->
<div class="btn" onClick={...}>提交</div>
```

约定：

- 优先用原生标签：`button`、`a[href]`、`input`、`select`、`textarea`。
- 自定义组件必须补 `role`，并保证键盘可达（`tabindex`、Enter/Space 触发）。
- 图标按钮必须有可访问名称，见 P1 第 1 条。

### 2. 输入控件必须关联标签

助理靠可访问名称定位控件。名称来源优先级：`aria-label` > `aria-labelledby` > `label[for]` > 包裹式 `label` > `placeholder`。至少提供一种：

```html
<!-- 好：label for -->
<label for="card-title">标题</label>
<input id="card-title" type="text" />

<!-- 好：aria-label -->
<input type="search" aria-label="检索卡片" />

<!-- 坏：只有 placeholder。占位符在输入后消失，且语义最弱 -->
<input type="text" placeholder="标题" />
```

### 3. 页面用 landmark 划分区域

assistant-web 的区域裁剪依赖 landmark 角色。每个页面至少有明确的 `<main>`；对话框、侧栏、工具栏分别用 `dialog`、`complementary`、`toolbar` 标注：

```html
<main aria-label="卡片编辑区">…</main>
<nav aria-label="侧栏导航">…</nav>
<dialog>…</dialog>
```

- 区域命名（`aria-label`）用业务语言（如「归属选择」），不要用实现语言（如「section-2」）。
- `section` 与 `form` 只有带 `aria-label` 才会被识别为区域。

### 4. 模态对话框用 dialog 语义

assistant-web 在未指定区域时优先扫描打开的对话框。用原生 `<dialog>` 或 `role="dialog"` 实现，打开时标注 `aria-modal="true"`：

```html
<dialog aria-label="新建卡片">…</dialog>
```

避免自绘浮层不带 dialog 语义：助理会把它当普通内容，`snapshot` 不会聚焦它。

---

## P1 可操作质量（不满足则操作不可靠或易错）

### 1. 名称必须在快照中可识别

可访问名称出现在快照文本里，是助理定位的主要线索：

- 名称稳定且业务化：`提交`、`归属`，不要 `btn1`、`-`、`undefined`。
- 图标按钮必须有 `aria-label`：`<button aria-label="清空对话"><Icon /></button>`。
- 名称长度控制在 120 字符内（超长会被截断）；列表条目名称不要全部相同，至少含区分信息。

### 2. 状态用标准属性表达

助理读取以下状态并在快照中标注，控件状态必须落在标准属性上：

| 状态 | 属性 | 快照表现 |
| --- | --- | --- |
| 禁用 | `disabled` 或 `aria-disabled="true"` | `disabled` |
| 选中（tab/option） | `aria-selected="true"` | `selected` |
| 展开/折叠 | `aria-expanded` | `expanded=true/false` |
| 校验失败 | `aria-invalid="true"` | `invalid` |
| 必填 | `required` | `required` |
| 加载中 | `aria-busy="true"` | `wait` 工具以此判定空闲 |
| 结果反馈 | `role="status"` 或 `role="alert"` | 助理用 `wait` 等待它出现 |

自绘状态（如用 class 表达的 `is-disabled`）助理读不到。加载与结果反馈是 `wait` 工具的核心依据：

```html
<!-- 提交中：容器标 aria-busy -->
<form aria-busy={submitting || undefined}>…</form>

<!-- 操作结果：用 status 而不是 toast 组件裸文本 -->
<div role="status">已保存：卡片 A</div>

<!-- 错误：用 alert -->
<div role="alert">标题不能为空</div>
```

### 3. 表单值必须与 React 受控状态同步

assistant-web 的 `fill` 通过原生原型 setter 派发 `input`/`change` 事件。只要控件是标准受控写法，状态就会同步。要求：

- 受控组件用 `value` + `onChange`，不要用只读的 `defaultValue` 表达业务值。
- 不要在 `onChange` 里做拦截后不同步（如静默忽略非法值但不标 `aria-invalid`），助理会以为已生效。拒绝时标 `aria-invalid` 并用 `role="alert"` 给出原因。
- 复杂选择器（日期、级联、富文本）尽量落到原生控件；必须自绘时补 `role`（`combobox`、`listbox`、`option`）并支持键盘。

### 4. 动作执行后的反馈可等待

助理触发动作后需要可靠判断「做完了」：

- 异步动作期间容器 `aria-busy="true"`，完成后移除。
- 成功/失败结果落在 `role="status"` / `role="alert"` 节点，文本含业务结果（如「已保存：xxx」）。
- 路由跳转后新页面有明确 landmark，助理靠它确认到达。

---

## P2 协作友好（提升复杂协作效率，可选）

### 1. 长列表可检索

快照对同一容器的子项默认截断到 40 项。长列表保证每项是独立语义节点且名称含区分信息，助理用 `find` 按文本检索，不依赖全量展开：

```html
<!-- 每项名称含标题，find text="TLB" 能命中 -->
<li><button>编辑：TLB 预取</button></li>
```

### 2. 表单分组命名

成组的字段用带名称的容器聚拢（`fieldset`/`role="group"` + `aria-label`），`snapshot` 以区域名裁剪时能整组命中：

```html
<fieldset aria-label="凭证信息">…</fieldset>
```

### 3. 数据表用表格语义

表格用原生 `<table>`（含 `<th>`），不要用 div + grid 样式模拟。行内操作按钮命名含行标识（`删除：卡片 A`），避免助理对同名按钮误点。

### 4. 页面标题与状态变化

文档 `<title>` 反映当前视图；重要状态切换（如进入编辑态）同步到 title 或 `role="status"`，助理在长会话中靠它校准上下文。

---

## 改造清单

按优先级落地，P0 是助理可用的底线：

- [ ] P0-1 所有可交互元素有角色（原生标签或显式 `role`）
- [ ] P0-2 所有输入控件有关联标签（label / aria-label）
- [ ] P0-3 每页有 `<main>`，弹层用 dialog 语义并命名
- [ ] P0-4 模态对话框用 `<dialog>` 或 `role="dialog"`
- [ ] P1-1 图标按钮有 aria-label，名称业务化且稳定
- [ ] P1-2 禁用/选中/展开/校验/必填用标准 ARIA 属性
- [ ] P1-3 加载中 `aria-busy`，结果 `role="status"`，错误 `role="alert"`
- [ ] P1-4 受控表单值与状态严格同步，拒绝时标 `aria-invalid`
- [ ] P2-1 长列表条目是语义节点且名称可区分
- [ ] P2-2 成组字段用命名分组
- [ ] P2-3 数据表用原生 table 语义，行内按钮名含行标识

## 验收方式

改造后的页面用 assistant-web 实测闭环，不逐条人工核对：

1. 对页面执行 `snapshot`，确认关键区域与全部可交互控件出现在快照中且名称可识别。
2. 让助理 `find` 一个指定控件并 `read` 其值，确认定位与读取正确。
3. 让助理 `fill` 表单并触发提交，确认预填同步到业务状态、结果出现在 `role="status"` 且 `wait` 可等待。
4. 确认页面没有为助理提供任何专用接口、隐藏 DOM 或调试钩子，助理对页面的全部能力只来自页面语义。
