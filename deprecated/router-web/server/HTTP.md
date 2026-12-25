# router-web HTTP 接口说明

`apps/router-web/server` 默认监听 `0.0.0.0:8099`（可通过 `ROUTER_WEB_HOST`、`ROUTER_WEB_PORT` 覆盖），数据持久化于 `$URSI_HOME/router-web/tickets.json`（可通过 `ROUTER_WEB_STATE` 覆盖）。

## 接口清单

- `GET /api/health`
  - 返回 `{ ok: true, stateFile: string, ticketCount: number, ruleCount: number }`
- `GET /api/overview`
  - 返回 `{ tickets: RouterTicket[], rules: RouterPresetRule[] }`
- `GET /api/tickets`
  - 返回 `{ tickets: RouterTicket[] }`
- `GET /api/tickets/:id`
  - 返回单张工单 `{ ticket: RouterTicket }`
- `POST /api/tickets`
  - 创建工单。必填字段为 `title` 与 `brief`（可选 `tags`、`source`），或传入完整 `RouterTicket` 覆写保存；返回 `{ ticket: RouterTicket }`
- `PUT /api/tickets/:id`
  - 更新指定工单字段（如 Plan 内容、状态流转、执行产出、批注、闭环结论等），返回 `{ ticket: RouterTicket }`
- `DELETE /api/tickets/:id`
  - 删除指定工单，返回 `{ ok: true, deletedId: string }`
- `GET /api/rules`
  - 返回路由匹配与执行器预设规则 `{ rules: RouterPresetRule[] }`
- `PUT /api/rules`
  - 批量保存路由预设规则 `{ rules: RouterPresetRule[] }`
