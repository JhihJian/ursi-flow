# tmux 终端

侧栏用 `@ursi/sidebar`：设备树用 `SidebarGroup` 与 `SidebarRow`，右键菜单用 `ContextMenu`，不自写行与树。
连接的新建、编辑、删除、导入、自检都在 fs-web 的「设备」对话框里，本模块侧栏不提供这些入口。
不用 alert / prompt / confirm，错误就地显示。

## device-tree
- 设备为父行，默认收起；点父行或展开箭头展开并选中该设备。
- 仅自动检索与刷新当前选中设备的 tmux 会话子级，不批量检索全部设备，只列远端 `tmux ls` 的真实会话。
- 设备行右键只有 Open、New session、Refresh devices；空白处为 Refresh devices。
- 展开设备只展开，不附带打开终端。
- 点会话子行在终端区顶部标签栏打开或激活对应标签，不在侧栏内切换。
- 设备清单来自 fs-web，fs-web 不可达时就地说明，不弹窗。
