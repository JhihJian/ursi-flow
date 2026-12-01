# `crossing-web` — 跨应用实体与关联交汇台

## 意图

作为工作台右侧常驻辅助模块（与 `fs-web` 并列停靠），汇总各业务应用的工作对象（`object`）与过程产物（`item`），在不建立公共数据库的前提下展示全局三态进度、上下游关系图，并支持跨应用跳转。

## 关键行为

1. **无独立数据库**：只通过组合根注入的 `EntityProvider` 拉取卡片与关系，自身仅在 `localStorage` 保留筛选与视图偏好。
2. **侧栏关联视图**：
   - 跟随左侧当前选中的实体（或手动点击聚焦），展示其卡片信息、上游来源 `object`、挂在名下的 `item`（可展开摘要）、下游派出的 `object`。
   - 未选中实体时默认列出所有「进行中（`in_progress`）」的 `object`。
3. **主区全局视图（伴随分屏 / 独显）**：
   - 看板视图：按「待开始 / 进行中 / 已完结」三列汇总各应用 `object`。
   - 关系图视图：展示上下游节点（`object` 实线、`item` 虚线）与动作边（`verb`）。
   - 支持按应用、位置 URI、关键词筛选。

## 验证

```bash
npm run typecheck -w @ursi/crossing-web
node --test apps/crossing-web/web/src/graph.test.ts
```
