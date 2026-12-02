---
parent: ../SPEC.md
depends-on:
  - ../engine/SPEC.md
references:
  - HTTP.md
  - ../../../docs/design/kb-web/IMPLEMENTATION.md
---

# kb-server HTTP 服务薄适配层

## 功能意图

`kb-server` 是构建在 [`kb-engine`](../engine/SPEC.md) SDK 之上的极薄 HTTP 适配层，本身不包含任何卡片校验、编号分配或存储逻辑。它实例化 `kb-engine`，将引擎 SDK 方法一对一映射为同源 `/api` JSON 路由，并在独立部署时托管前端静态资源。

## 路由与引擎接口映射

- **只读路由**：将查询请求直接转发至 `engine.listCards`、`engine.getCard`、`engine.search`、`engine.check`，原样返回带基线版本标识的 JSON 结果。
- **写入路由**：将事务提交请求转发至 `engine.commit`（支持 `dryRun`）。
- **目录切换与初始化**：校验位置契约 URI（仅接受本机 `file:///abs/path`）并重新绑定或初始化 `kb-engine` 实例。
- **工具服务路由**：在 Web 服务内伴随挂载标准 HTTP 工具服务入口，复用当前绑定的 `kb-engine` 实例响应外部 Agent 远程调用。

## 关键功能与验收

### 1. 引擎一对一 HTTP 投影

只读与写入路由直接转发到 `engine` 方法，不额外持有校验、编号或存储逻辑。服务可独立启动并托管 [`kb-web`](../web/SPEC.md) 构建产物，不依赖工作区其他服务在线。

#### 验收
- 所有 HTTP 响应结果、校验错误码与直接调用 `kb-engine` SDK 完全一致；非法参数与校验阻断分别映射为对应的标准 HTTP 状态码。
