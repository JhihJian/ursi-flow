---
parent: ../../SPEC.md
---

# 目录选择组件

## 功能意图

`@ursi/directory-picker` 给各应用的「输入服务器目录」场景一个统一的选目录器：路径输入 + 候选列表，双栏排布，左栏设备列表带检索，右栏输入即时联想。包只含 UI 与交互，不含数据获取：数据由调用方注入 `listDir`、可选的 `createDir` 与 `devices`，服务端各自的浏览路由负责位置解析、realpath 规范化、目录校验与排序。注入 `createDir` 时右栏多一个「新建文件夹」入口：内联表单在当前导航位置下建一层，成功后自动进入新目录，失败就地显示；不注入就没有这个入口。定位与 `@ursi/sidebar` 相同：共享 UI 包，不是业务模块。

版面有两种（`variant`）：`inline`（默认）适合窄栏内嵌，双栏横排；`dialog` 适合模态弹框里的宽版面，左栏更宽、列表更高，宽度由调用方的弹框控制。窄侧栏里放不下双栏时不要硬塞，用 `dialog` 配合 `@ursi/sidebar` 的 `Dialog` 弹框。

位置的身份是 URI，与 `@ursi/location` 一致：`file:///abs` 是本机，`ssh://<设备名>/abs` 是远程设备。输入切分（`splitInput`）与候选过滤（`filterEntries`、`pickCandidate`）都用 `@ursi/location/listing` 的纯函数，包不自己拼路径或另立一套前缀规则。

包导出 `DirCompleter`、`DirCompleterProps`、`usePathCompletion`、`CompletionDevice`、`DeviceOption`、`ListDirFn`、`CreateDirFn`、`DirEntry`、`DirListing` 与 `style.css`（`.dp-completer*`）。`CompletionDevice` 与 `DeviceOption` 是同一个类型的两个名字：前者是 hook 里的说法，后者是调用方注入设备清单时的说法。

## 关键功能与验收

### 双栏选目录器（`DirCompleter`）

左栏设备列表：本机固定第一项，下面是已登记设备，当前设备高亮；列表上方有检索框，按名称或命令子串过滤。右栏是路径输入 + 子目录列表 + 提交按钮。左右两栏共用一个键盘焦点：焦点在检索框时按键归左栏，在路径框时归右栏。

#### 验收

- **版面**：`variant=inline`（默认）双栏横排，适合表单内嵌；`variant=dialog` 左栏加宽、列表加高，适合弹框；没有登记设备时两种版面都退成单栏。提交按钮是外壳同款的实心主按钮样式。
- **切分**：`splitInput` 把输入切成「要列的目录」与「过滤前缀」；前缀变化只在本地过滤，目录变化才发请求。过滤是前缀匹配、大小写不敏感、保持服务端顺序。
- **防抖**：目录变化后静默 200ms 才发一次请求，连续敲路径只发最后一次；`ssh://<半截设备名>` 阶段不发请求，直接按设备清单过滤。
- **generation 竞态**：并发请求只认最后一次回包，卸载或目录再变时在途回包作废；先发后回、后发先回都只显示最后一次请求的目录。
- **左栏检索**：按设备名、展示名与 `deviceCommandOf` 给出的命令子串过滤；点一下右栏就切到那台设备的根（本机切到 `~/`），检索框同时清空、焦点回到路径框。
- **键盘**：↑↓ 移高亮，回车进入高亮目录，Tab 补全唯一命中；没高亮时回车交回调用方（提交按钮或外层表单）；左栏里 ↑↓ 移高亮、Enter 选中高亮设备，两栏都要求 Enter/Escape `stopPropagation`，不抢占宿主快捷键。
- **Esc 两段**：先清过滤文字（保留目录），没有可清的过滤了才调 `onCancel`。左栏检索框里的 Esc 清空检索、不关对话框。
- **IME**：组合期（`isComposing` 或 `keyCode === 229`）不抢键，拼音候选未定时回车不被当成「进入目录」。
- **单击进入、双击选取**：单击行在 220ms 后进入该目录（留出双击窗口），双击直接选中该位置并取消待执行的单击；再点一次会重新计时。
- **新建文件夹**：注入 `createDir` 后右栏底部出「新建文件夹」入口，展开内联表单（名称输入 + 创建/取消），回车创建、Esc 收起；名称为空或含 `/` 时创建按钮禁用；调用目标一律取服务端规范化过的当前位置，成功后输入框进入新目录并刷新清单，失败就地显示、表单保留可改名重试；`ssh://` 设备联想阶段不出入口。未注入 `createDir` 时整组入口不存在。
- **提交失败就地显示**：调用方的 `error` 优先于「该目录读不出来」的错误，就地替掉列表、不关对话框；`pending` 时提交按钮禁用，空输入禁用。
- 11 例组件测试覆盖以上行为（`npm test -w @ursi/directory-picker`）。

## 归属与边界

- 父级：[ursi-flow](../../SPEC.md)。只依赖 `@ursi/location`（位置契约与 listing 纯函数），React 为 peer，零其它运行时依赖。
- 样式在 `style.css`，类名统一 `dp-completer` 前缀，无全局选择器、无 `position: fixed`；颜色直接消费外壳 `--ws-*` 变量、一层回退，不定义自己的变量体系。组件自己 `import './style.css'`，调用方不必单独引样式。
- 数据由调用方注入 `listDir`、可选的 `createDir` 与 `devices`，包不发请求、不缓存、不发现设备。`listDir` 与 `createDir` 收到的目标里 `~`、`/abs` 这类本机简写与位置 URI 混在一起，原样透传，由服务端展开。
- 位置切分与过滤来自 `@ursi/location/listing`，包不重复实现。
- 浏览是 fs-web 的能力：todo-web 与 flow-web 不加自己的浏览路由，`listDir` 由组合根注入 fs-web 导出的命令；pi-web 用自己的浏览路由。模块之间不 import，接入经各自的 api 封装。
