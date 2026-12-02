# Flow 工作台

侧栏与选目录器用共享组件：列表行与右键菜单用 `@ursi/sidebar`，选目录用 `@ursi/directory-picker` 的 `DirCompleter`，不自造第二套。
不用 alert / prompt / confirm，错误就地显示。

## flow-home
- flow home 的编辑区下方内嵌选目录器，数据源由组合根注入，flow 自己不加浏览路由。
- flow home 只接受本机目录，选目录器不出设备栏，选中即保存。
- 没有组合根注入时（独立部署）只留手输框。

## flow-list
- 侧栏列出 flow home 下每个包含 `FLOW.md` 的子目录，目录名即 Flow 标识。
- 行的视觉与右键菜单用 `@ursi/sidebar` 的 `SidebarRow` 与 `ContextMenu`，不自写行样式。
