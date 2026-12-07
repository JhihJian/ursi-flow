# Pi 工作台

一个侧栏、两种页面：侧栏用 `@ursi/sidebar` 的 `SidebarRow` 与 `SidebarGroup`，右键菜单用 `ContextMenu`，不自写行与树。
选目录用 `@ursi/directory-picker` 的 `DirCompleter`：窄侧栏不内嵌双栏选目录器，路径输入框旁「浏览」按钮打开 `Dialog` 弹框选目录（`variant=dialog`），数据源由组合根注入 fs-web 的 `browse`，pi 自己不加浏览路由。
不用 alert / prompt / confirm，错误就地显示。

## home-list
- 配置页新增 pi home 时，路径输入框旁「浏览」按钮打开弹框选目录器，左栏可检索设备，右栏输入即时联想，选中的位置回填给输入框。
- pi home 只能在本机：弹框里选中远程位置就地报「pi home 只能在本机」，不保存。
- 独立入口没有组合根时不渲染「浏览」按钮，只保留手输。

## session-list
- 会话列表按目录分组，分组与行用 `@ursi/sidebar` 的 `SidebarGroup` 与 `SidebarRow`（不渲染折叠箭头，用缩进表达父子关系）。
- 点分组行把目录设为新对话的 cwd。
- 从界面发起的会话在行尾带一个来源图标，与命令行起的会话一眼分得开；会话页标题旁也显示同一个图标，鼠标停上去说明「从 pi-web 界面发起」。
