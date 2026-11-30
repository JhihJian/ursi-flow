---
parent: ../../SPEC.md
---

# 侧栏共用组件

## 功能意图

`@ursi/sidebar` 收编各应用侧边栏里重复实现的三样东西：列表行 `SidebarRow`（主标签 + 说明）、可折叠分组 `SidebarGroup`（父行 + 子级树）、右键菜单 `ContextMenu`。收编前 `ContextMenu` 在 todo-web、tmux-web、fs-web、pi-web（会话与配置两处）各有一份几乎相同的拷贝，其中四份用 `position: fixed` 挂到 `document.body`，违反 [workspace-shell 契约](../workspace-shell/MODULE-CONTRACT.md) 第 6 节。今后改侧边栏行的视觉或右键菜单，只改这一个包。另一个组件 `Dialog` 是模态对话框：模态对话框 Dialog 是 workspace-shell 契约第 6 节允许的唯一 `position: fixed` 例外（遮罩要盖住整个视口、打断宿主的一切操作），其余浮层仍旧 absolute 挂模块容器。

包导出 `SidebarRow`、`SidebarGroup`、`ContextMenu`、`Dialog` 与 `style.css`（`.sb-row*`、`.sb-group*`、`.sb-menu*`、`.sb-dialog*`）。它与 `@ursi/directory-picker` 同类：共享 UI 包，不是业务模块，不持有数据，不含请求。

设计上刻意不做的：

- 不做「树」组件。八个列表里只有 tmux-web 的 `DeviceTree` 是真正的两级树，其余都是平铺列表，「树」是伪命题。
- `SidebarRow` 不枚举业务状态。拖放、错误、折叠这些状态由调用方拼进 `className`，拖放库的 DOM 引用走 `rowRef`，行里多出来的东西走 `leading` / `trailing` / `children`。组件只开 `onClick`、`onContextMenu`、`rowRef` 三个口子，差异再大也不用改组件。
- 不定义自己的变量体系。颜色直接消费外壳的 `--ws-*` 变量，一层回退。

## 关键功能与验收

### 列表行（`SidebarRow`）

`<SidebarRow label meta? />`。一行 = 主标签 + 说明（可选），没有说明就是单行。结构固定：`leading | main（label / meta / children）| trailing`，`main` 纵向，说明在主标签下方。全部侧边栏行都是这一种布局，没有第二种。

根元素默认是 `button`（行天然可点、可聚焦、可被键盘触发），带 `sb-row`，`active` 加 `is-active`。行里要嵌套按钮时传 `as="div"`，HTML 不允许 button 嵌套 button，此时键盘可达由内嵌按钮自己保证。

调用方的口子：`onClick`、`onContextMenu`、`rowRef`（dnd-kit 的 `setNodeRef`）、`className`（业务状态类拼这里）、`title`、`ariaCurrent`、`data-*`、`as`。行里多出来的东西走 `leading`（图标）、`trailing`（徽标、未就绪标记）、`children`。

竖线用 `inset box-shadow` 画，不用 `border-left`：调用方常有自己的边框与内边距重置，`box-shadow` 不会被它们覆盖，也不占盒模型宽度。代价是行内容比原来左移 2px，`SidebarRow` 默认左内边距多给 2px 补偿，调用方覆盖内边距时也要多给 2px。

不接的：fs 文件树（虚拟化，行高由测量驱动）。

### 分组（`SidebarGroup`）

`<SidebarGroup open onToggle onClick? label>{children}</SidebarGroup>`。父行 + 子级列表，只管三件事：chevron、缩进、参考线。

- `open` 受控，状态由调用方持有。**点父行 = 翻转 + 模块的选中**：先触发 `onToggle` 再触发 `onClick`。点 chevron 只翻转，不触发 `onClick`，它的点击也不冒泡到父行。`onToggle` 只管翻转，选中之类的模块行为放 `onClick`，两边各管一件事。传入 `chevron={false}` 时可隐去箭头与参考线，仅靠缩进表达父子关系（如 pi 会话列表）。
- 嵌套深度自动 +1（Context 传递），调用方不传 `depth`。每级缩进 12px，父行 `padding-left = 6px + depth × 12px`，子级容器 `margin-left = depth × 12px`，参考线 `left = 13px` 正好对齐父行 chevron 中心，子级行再缩进 24px。
- 父行是 `div`（chevron 是 button），父行的 `active`、`title`、`onContextMenu`、`className`、`meta`、`trailing` 透传到内部 `SidebarRow`。
- `children` 是什么由调用方决定，通常是 `SidebarRow` 或另一个 `SidebarGroup`。子级里的行点击不触发父行 `onToggle`。

两处用它，都是「点行翻转，顺带做该模块的选中」：ssh 连接树点父行翻转并选中连接（`selectConnection`）；pi 会话分组点父行翻转并把该目录设为新对话的 cwd（composer 栏的目录跟着变，用户能看到反馈）。原来 pi 组头是两个独立按钮（箭头折叠、目录名只设 cwd），用户点行没反应，和 ssh 不一致。

预览页：`npm run dev -w @ursi/sidebar`，起在 `0.0.0.0:5175`，四栏分别演示基础单行、说明行、分组树（含嵌套）、右键菜单与二次确认。页面在 `preview/`，不进 build 也不进 typecheck，样式加载顺序与真实应用一致（外壳变量 → 本包 → 页面排版）。

竖线用 `inset box-shadow` 画，不用 `border-left`：调用方常有自己的边框与内边距重置，`box-shadow` 不会被它们覆盖，也不占盒模型宽度。代价是行内容比原来左移 2px，`SidebarRow` 默认左内边距多给 2px 补偿，调用方覆盖内边距时也要多给 2px。

`meta` 槽默认单行截断。要多行说明时，调用方给自己的 `.sb-meta` 加 `display: flex; flex-direction: column`（pi Home 行的路径 + 摘要就是这样）。行里要嵌套交互元素时传 `as="div"`。

**通配重置会吃掉行的内边距**：有的模块用 `.module-root * { margin: 0; padding: 0 }` 做全局复位，优先级高于 `.sb-row`，调用方要在自己的行类上显式给回内边距（pi Home 行的 `.preset-item` 就是这样）。

#### 验收

- `style.css` 在各入口于模块样式**之前**加载（shell-web 的 `registry.tsx` 与各独立入口的 `main.tsx` 均已如此）。模块自己刻意的底色（如 todo 拖拽悬停的白底）因此能盖过 `.sb-row:hover` 的灰底。
- `SidebarRow` 已接入全部侧边栏行：todo 项目项（目录与统计合成一段说明）、ssh 子行、pi 会话项、pi Home 行（label 名 + 来源，meta 路径 + 摘要两行，trailing 重命名失败的 `!` 标记）、flow 项、fs 目录行。`SidebarGroup` 已接入：ssh 连接树、pi 会话分组（原 `useGroupFold` 之上的自写组头与「显示更多」都进了子级）。仓库里不再有裸用 `.sb-row` 类的地方，也没有自写的可折叠树。
- 接入后 ssh 子行由 26px 单行变为两行（名 + 时间），与其它列表行一致。
- hover 灰底统一为 `--ws-line`（#e5e5e5），选中态与 hover 同色，只靠左侧竖线区分。todo 与 flow 原本就是这样；pi 会话原本 hover #f5f5f5、选中 #e5e5e5 两级，统一后降为一级，与仓库主流一致，不为此新增外壳变量。fs 目录行激活底色由 8% 墨色淡染改为同色。
- 行有圆角时（fs 目录行 4px），`inset box-shadow` 竖线跟随圆角，视觉上无碍。
- 行与菜单无全局选择器。本包只有 `.sb-dialog-backdrop` 一处 `position: fixed`，见下面的「模态对话框」一节。

### 右键菜单（`ContextMenu`）

`<ContextMenu state onClose container />`。`state` 为 `null` 时不渲染。`container` 必填，菜单 portal 进它并用 `position: absolute` 定位，容器自己要有 `position: relative` 且不滚动。

`MenuState` 是 `{ x, y, heading?, items }`，`x/y` 是**容器相对坐标**：调用方用 `event.clientX/Y` 减去 `container.getBoundingClientRect()` 的 `left/top` 得到。`heading` 是顶部说明行，用于删除确认。`MenuItem` 是动作项 `{ type?: 'item', label, onSelect, danger?, disabled?, reason?, icon?, checked? }` 或分隔线 `{ type: 'separator' }`。

定位：宽固定 200，动作行高固定 30，分隔线高 9。右侧放不下就左翻到指针左边，翻过去也放不下（窄栏）就贴左。上下夹在容器内。关闭时机：点菜单外、Esc、窗口 resize、任何滚动（菜单自身内滚除外）。点菜单项先关再执行 `onSelect`。容器未挂载时（ref 回调首次给 `null`）不渲染也不挂监听，Esc 不会误触发 `onClose`。

点菜单外是非模态的：捕获阶段拦掉这次 `pointerdown`（宿主不会因此开始拖节点），但 `click` 照常到宿主。菜单开着时点另一行就是切到那一行，不用点两次。

焦点：打开后焦点进第一个可用项，关闭后还给打开前的焦点元素。二次确认（菜单直接换成另一个菜单，不经过 `null`）不还焦点，直接进新菜单的第一项。

二次确认模式：调用方在第一层菜单项的 `onSelect` 里用 `document.querySelector('[data-xxx-id]').getBoundingClientRect()` 取目标 rect，换算成容器相对坐标后再开一层带 `heading` 的确认菜单。

#### 验收

- 替换了全部七份拷贝：todo 项目列表、任务表格、任务关系图，ssh 连接树与终端区，fs 文件树与目录列表，pi 会话与配置。仓库里不再有本地 `ContextMenu` 实现。
- todo、fs、pi 配置三家原来是视口坐标，已改为容器相对坐标；ssh 与 pi 会话原本就是。
- todo 工作区（任务表格、任务图）的容器是 `.todo-workspace` 根，经 `MenuContainerProvider` 下发；关系图的三处 `setMenu` 收口到一个 `openAt`。
- `ContextMenu` 21 例：坐标夹紧与左翻、点外关闭（拦 pointerdown 不拦 click）、Esc、resize、页面与容器内滚动、点菜单内不关、禁用项不触发、先关再选、容器为 null 不渲染、焦点进入与归还、重渲染不抢焦点、二次确认不还焦点。`SidebarRow` 7 例：根元素与类名、className 拼接、固定结构与空槽不渲染、单行、透传属性、事件与 rowRef、as=div。`SidebarGroup` 5 例：open 渲染子级与 aria、父行 div 与 chevron 不嵌套、点父行与 chevron 各触发一次、透传到父行、嵌套深度自动 +1 与显式覆盖、子级点击不冒泡（`npm run test:sidebar`）。

### 模态对话框（`Dialog`）

`<Dialog open title onClose width? />`。`open` 为 false 时不渲染。`open` 为 true 时 portal 到 `document.body`：遮罩（固定 `inset: 0`，半透明底）+ 居中面板（`role="dialog"`、`aria-modal="true"`、`aria-label={title}`），面板由标题行（衬线小标题 + 右上角关闭按钮）与内容区组成，`width` 默认 420px。

关闭方式三种：点关闭按钮、点遮罩空白、Esc。面板内的点击不冒泡到遮罩，从面板里拖选文字松手落在遮罩上也不误关（遮罩只认 `event.target === event.currentTarget`）。

焦点：每次打开都重记一次打开前的 `activeElement`，并把焦点移到面板内第一个可聚焦元素（一个都没有时落在面板本身，`tabIndex=-1`）；关闭后还给打开前的元素。Tab 循环限制在面板内：最后一项 Tab 回第一项，第一项 Shift+Tab 到最后一项。

这是本包唯一的 `position: fixed`，也是[契约](../workspace-shell/MODULE-CONTRACT.md)第 6 节给出的唯一例外。非模态浮层（右键菜单、点击弹层）继续用 `ContextMenu`。

#### 验收

- `Dialog` 10 例：`open=false` 不渲染、portal 到 body 且 `role`/`aria-modal`/`aria-label`/宽度正确、`width` 可覆盖、点关闭按钮、Esc、点遮罩关闭而点面板内不关、关闭后监听移除、打开时焦点进第一个可聚焦元素、无可聚焦元素时落在面板、关闭后焦点归还且再次打开重记、Tab 不进不出面板（`npm run test -w @ursi/sidebar`）。
- `style.css` 里 `position: fixed` 只出现在 `.sb-dialog-backdrop` 一处，其余类名无全局选择器、无 `fixed`。

### 菜单容器的选择

菜单容器要满足两点：不滚动，且 `position: relative`。各模块的接法：

- todo：侧栏 `ProjectList` 外面多包一层 `.project-list-frame`（不滚动）作容器，内层 `.project-list-body` 照旧滚动；工作区用 `.todo-workspace` 根，经 `MenuContainerProvider` 下发到任务表格与关系图。
- ssh：既有侧边栏根。
- pi：`.pi-sidebar` 根经 `menuContainer` prop 下发到会话与配置两处。
- fs：`.wsx-explorer` 根，经 `MenuContainerProvider` 下发到两列列表。

#### 验收

- 各模块 typecheck 通过，既有测试通过（pi 55 例、todo 89 例、flow 36 例）。

## 归属与边界

- 父级：[ursi-flow](../../SPEC.md)。零运行时依赖（React 为 peer），不依赖其它 `packages/`。
- 各模块 package.json 以 `"@ursi/sidebar": "*"` 依赖，样式由入口或组合根引入，模块之间不互相 import。
- 后续新应用接侧边栏行时：用 `SidebarRow`，业务状态拼进 `className`，覆盖内边距时左内边距多 2px；有子级用 `SidebarGroup`，自己持有 open 状态；右键菜单传一个不滚动且 `position: relative` 的容器。多个消费者共用一个容器时，用 Context 下发（Context 单独成文件，避免容器组件与消费者互相 import）。
- 工作区的菜单也用本包的 `ContextMenu`，容器规则相同；本包不管工作区的行样式。
