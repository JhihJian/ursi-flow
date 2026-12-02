---
parent: ../SPEC.md
depends-on:
  - ../engine/SPEC.md
---

# kb-mcp 知识库工具服务适配层

## 功能意图

`kb-mcp` 是构建在 [`kb-engine`](../engine/SPEC.md) SDK 之上的极薄工具服务适配层，本身不包含任何领域规则或存储逻辑。它将工具发现与调用协议直接映射为 `kb-engine` 方法调用，既可作为独立标准输入输出进程运行，也可挂载在 [`kb-server`](../server/SPEC.md) 内随 Web 服务一同向局域网开放，使外部 Agent 无需终端命令解析即可结构化地完成检索、点读、校验、初始化与原子提交。

## 工具与引擎接口映射

| 工具名称 | 映射的 `kb-engine` 方法 | 说明 |
| --- | --- | --- |
| `kb_list_cards` | `engine.listCards` | 列出知识库全部卡片摘要、基线版本与问题计数 |
| `kb_search` | `engine.search` | 按关键词检索知识卡全文、隐含邻域与双向引文脉络 |
| `kb_get_card` | `engine.getCard` | 读取指定编号或别名知识卡的完整内容与关系链路 |
| `kb_check` | `engine.check` | 执行全库规则与图一致性检查，返回问题清单 |
| `kb_submit` | `engine.commit` | 执行原子写事务（支持 `dryRun` 试运行与编号预览） |
| `kb_init` | `engine.initRepo` | 在目标目录初始化卡片盒知识库版本仓 |

## 关键功能与验收

- 除协议编解码与参数校验外不持有独立业务状态；同一知识库目录下通过 `kb-mcp`、`kb-cli` 与 `kb-server` 读写的结果完全一致。
- 支持通过启动参数、环境变量或单次调用参数显式指定目标知识库位置，未指定时自动解析默认绑定目录。
- 阻断性校验失败或参数非法时以工具错误形态返回结构化问题码与修复提示，不破坏既有版本基线。
- 配套提供 `skill/kb-mcp/SKILL.md`（不自动安装，由使用者按需手工引入），指导通过 MCP 接入的 Agent 按“检索 → 点读 → 试运行 → 提交”闭环操作。
