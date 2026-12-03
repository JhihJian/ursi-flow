# SUMM-Todo 全局任务关系图设计

本文档描述在 `todo-web` 现有「图」视图中新增「全部项目」范围的设计，使看板能在单张画布上按项目分组展示并维护所有项目的待办任务。

## 1. 目标与边界

- **入口复用**：在任务区「图」视图头部增加 `当前项目` / `全部项目` 范围切换，不新增第三种主视图标签。
- **结构复用**：每个项目渲染为一个大分组框（泳道/区块），内部直接复用 `src/lib/task-graph.ts` 的 `buildTaskGraph` 完成 `parent_id` 嵌套与 `pre_id` 连线布局，并复用各项目在 `localStorage` 中已有的手动节点坐标。
- **交互完整**：保留单项目图的全部交互（打开详情、状态切换、父子嵌套、前置连线、右键菜单、位置记忆、`Cmd/Ctrl+Z` 撤销），并补充**跨项目拖改归属**（改变 `project_id`）与跨项目 `pre_id` 连线。
- **无新增后端接口**：服务端 `GET /api/tasks` 在不传 `project` 参数时已返回全量任务（含 `project_id: null` 的未归属任务），前端直接复用。

## 2. 界面布局与数据流

### 2.1 头部与范围切换

任务区头部（`TaskSection.tsx`）在 `view === 'graph'` 时保留左侧规则说明与右侧操作区，在 `reset layout` 与 `列表 / 图` 切换之间增加范围切换组：

- `当前项目`（默认）：沿用现有单项目图逻辑，拉取 `GET /api/tasks?project=<selectedProjectId>`。
- `全部项目`：拉取 `GET /api/tasks`（不带 `project` 过滤），按项目容器分块渲染全量任务。

范围选择存入 `localStorage` 的 `todo-web.graph-scope`（`'project' | 'all'`），刷新后保持。

```mermaid
flowchart LR
  Header["任务区头部 (view = graph)"] --> Scope["范围切换: 当前项目 / 全部项目"]
  Scope -->|当前项目| FetchOne["GET /api/tasks?project=id"]
  Scope -->|全部项目| FetchAll["GET /api/tasks"]
  FetchOne --> SingleLayout["buildTaskGraph(tasks, pos[projectId])"]
  FetchAll --> GlobalLayout["buildGlobalTaskGraph(tasks, projects, allPositions)"]
  SingleLayout --> Canvas["TaskGraph 画布与 SVG 连线"]
  GlobalLayout --> Canvas
```

### 2.2 状态管理（`todo-store.ts`）

- 新增状态字段：
  - `graphScope: 'project' | 'all'`（从 `todo-web.graph-scope` 初始化）。
  - `allGraphPositions: Record<string, GraphPositions>`（或按需通过 `readPositions(projectId)` 读取全量项目坐标缓存，配合 `UNASSIGNED_KEY = '__unassigned__'` 读写未归属分组坐标）。
- `refreshGraph()` 根据 `graphScope` 决定调用 `api.listTasks({ project: selectedProjectId })` 还是 `api.listTasks({})`：
  - `graphScope === 'all'` 时，切换左侧 `selectedProjectId` 不清空 `graphTasks`，也不清空 `graphUndo`（因为图内容不随侧栏选中变化）。
  - 在 `graphScope === 'all'` 下新增、修改、删除任务或拖拽改归属后，同时触发 `refreshProjects()`（更新左侧各项目计数）与 `refreshGraph()`（更新全局图）。

## 3. 两级布局算法（`buildGlobalTaskGraph`）

在 `src/lib/task-graph.ts` 中新增 `buildGlobalTaskGraph(tasks, projects, positionsByProject)`，产出全局容器列表 `lanes`、平铺的节点列表 `nodes`、全局与内部合并后的 `edges`，以及画布总宽高。

```mermaid
flowchart TD
  AllTasks["全量任务 tasks"] --> Filter["1. 全局可见性裁剪 (open + 1-hop 相邻 done/cancelled)"]
  Filter --> Group["2. 按 project_id 分组 (null 归入 __unassigned__)"]
  Group --> SortLanes["3. 容器排序: 活跃任务数降序 -> 名称升序 -> 未归属置底"]
  SortLanes --> Inner["4. 各项目内部调用 buildTaskGraph(groupTasks, positions[pid])"]
  Inner --> Stack["5. 外层容器纵向堆叠，平移内部节点与局部连线坐标"]
  Stack --> CrossPre["6. 计算跨项目 pre_id 连线路径"]
```

### 3.1 可见性裁剪与跨项目边界

1. **全局裁剪**：先在全量 `tasks` 上执行与单项目相同的裁剪规则——保留所有 `pending`、`in_progress`、`blocked` 任务，以及与它们存在直接 `parent_id` 或 `pre_id` 关系的 `done` / `cancelled` 任务（含可见子树）。这样即使两个关联任务分别属于不同项目，已结束的前置/父任务也能被正确保留。
2. **跨项目 `parent_id` 降级**：如果某个任务的 `parent_id` 指向另一个项目的任务，在项目容器内部无法嵌套。在传入各项目 `buildTaskGraph` 前，将跨项目的 `parent_id` 视为 `null`（作为该项目容器内的根节点摆放），避免跨容器嵌套破坏泳道边界。
3. **跨项目 `pre_id` 保留**：同一项目内的 `pre_id` 由内层 `buildTaskGraph` 绘制；源任务与目标任务分属不同项目容器时，由外层 `buildGlobalTaskGraph` 在两者的全局绝对坐标之间生成虚线折线路径（同样参与 SVG 边渲染与右键 `remove`）。

### 3.2 容器排序与坐标计算

- **空项目处理**：没有可见任务的项目不生成容器，避免大量空泳道占用画布；若所有项目均无可见任务，显示空状态提示。
- **容器排序**：按容器内活跃任务数（`pending` + `in_progress` + `blocked`）降序排列，相同时按项目名称字典序升序；「未归属（Unassigned）」容器固定排在最后。
- **容器尺寸与堆叠**：
  - 常量约定：`LANE_PAD_X = 20`、`LANE_HEADER_HEIGHT = 36`、`LANE_PAD_BOTTOM = 20`、`LANE_GAP = 24`、`MIN_LANE_WIDTH = 320`。
  - 容器 `width = Math.max(MIN_LANE_WIDTH, innerLayout.width + LANE_PAD_X * 2)`（可选：或统一对齐到所有容器中的最大宽度，使纵向泳道右边缘整齐）。
  - 容器 `height = LANE_HEADER_HEIGHT + innerLayout.height + LANE_PAD_BOTTOM`。
  - 外层纵向依次堆叠，`lane.y` 从 `PADDING` 累加 `prev.height + LANE_GAP`。
  - 内部每个节点与局部连线的绝对坐标统一加上内容区偏移 `(lane.x + LANE_PAD_X, lane.y + LANE_HEADER_HEIGHT)`。
- **容器标题条**：左侧显示项目名称（未归属显示 `unassigned`），右侧显示该项目的活跃任务数，悬停 `title` 显示项目描述与位置 URI。

## 4. 交互与跨项目拖拽设计

### 4.1 命中检测与视觉反馈

- 每个项目容器外框挂载 `data-project-lane={projectId || '__unassigned__'}`。
- 拖动任务节点移动时（`mode === 'move'`）：
  1. 先按指针坐标 `(clientX, clientY)` 检测当前命中的 `[data-project-lane]`。
  2. **同项目内移动**：行为与单项目图一致——拖动顶层节点且与同项目节点重叠超过 50% 时高亮目标节点为父任务落点；否则按相对容器内容区的坐标更新 `graph-positions[projectId]`（根节点）或寻找同项目内落点（子节点）。
  3. **跨项目移动**（指针落入另一个项目的 `[data-project-lane]`）：
     - 目标项目容器外框显示虚线/实色高亮（复用 `.project-item.drop-over` 的视觉语义）。
     - 若在目标容器内同时与某个节点重叠超过 50%，额外高亮该目标节点。

### 4.2 落点写入规则与撤销

松手时的写入分支如下：

| 拖拽结果 | 写入字段 (`PUT /api/tasks/{id}`) | 本地坐标处理 | 撤销记录 |
| --- | --- | --- | --- |
| 同项目内空位 | 不发请求 | 更新 `positions[projectId][taskId]` | 不进撤销栈（与单项目图一致） |
| 同项目内重叠节点 > 50% | `{ parent_id: targetId }` | 清除该节点手动坐标 | 恢复原 `parent_id` |
| 跨项目容器内空位 | `{ project_id: targetPid, parent_id: crossProject ? null : oldParent }` | 从原项目坐标表删除 | 恢复原 `project_id` 与原 `parent_id` |
| 跨项目且重叠节点 > 50% | `{ project_id: targetPid, parent_id: targetId }` | 从原项目坐标表删除 | 恢复原 `project_id` 与原 `parent_id` |
| 左侧端点拖到任意节点（同/跨项目） | `{ pre_id: targetId }` | 不变 | 恢复原 `pre_id` |

> [!NOTE]
> 跨项目改归属时若任务原本有 `parent_id`（且父任务留在原项目），同步传 `parent_id: null` 解除跨项目父子关系，防止原项目父节点与新项目子节点之间出现悬挂嵌套；撤销时两字段一并回滚。

### 4.3 右键菜单与新建任务

- **任务节点右键**：保留 `remove parent`（存在时）、`new subtask`、`delete task`（二次确认）。在全局图下点击 `new subtask` 时，新建任务默认归属到该父任务所在的项目（`project_id = parent.project_id`），而不是左侧栏当前选中的项目。
- **项目容器空白处右键**：弹出 `new task`，打开详情面板新建态并绑定该容器对应的 `project_id`（未归属容器绑定 `null`）。
- **全局画布外空白处右键**：不提供无归属上下文的 `new task`，或仅在项目容器内提供，保证新建任务归属明确。
- **`reset layout` 按钮**：在 `全部项目` 模式下，点击 `reset layout` 清空当前图内所有可见项目的手动位置（含 `__unassigned__`）；节点右键 `reset position` 只清空该节点所属项目的对应记录。

## 5. 测试用例映射

| 验收条款 | 测试层次 | 验证要点 |
| --- | --- | --- |
| 范围切换持久化 | Store 单测 (`todo-store.test.ts`) | `setGraphScope('all')` 写入 `todo-web.graph-scope`，切换后调用无 `project` 参数的 `listTasks` |
| 按项目分组与两级布局 | 纯函数单测 (`task-graph.test.ts`) | 验证 `buildGlobalTaskGraph` 按项目分容器、容器排序、内部复用 `buildTaskGraph` 坐标、跨项目 `parent_id` 降级、跨项目 `pre_id` 生成连线 |
| 未归属任务与空项目裁剪 | 纯函数单测 (`task-graph.test.ts`) | `project_id: null` 归入 `__unassigned__` 容器并置底；无可见任务的项目不生成容器 |
| 跨项目拖改归属与撤销 | Store / 组件测试 | 跨项目拖放同时更新 `project_id` 与清空跨项目 `parent_id`，`undoGraphAction` 可同时还原两者 |
