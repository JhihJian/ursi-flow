---
parent: ../SPEC.md
depends-on:
  - ../engine/SPEC.md
references:
  - ../../../docs/design/kb-web/IMPLEMENTATION.md
---

# kb-cli 命令行薄适配层

## 功能意图

`kb-cli` 是构建在 [`kb-engine`](../engine/SPEC.md) SDK 之上的极薄命令行适配层，本身不包含任何领域规则或存储逻辑。它将本地终端参数与标准输入直接映射为 `kb-engine` 方法调用，以无颜色、无表格的纯文本输出结果，供无状态 Agent 在不依赖 HTTP 服务在线的情况下探查、建卡与迭代知识。

## 命令与引擎接口映射

| 子命令 | 映射的 `kb-engine` 方法 | 说明 |
| --- | --- | --- |
| `kb search <查询词> [--limit n]` | `engine.search` | 输出命中知识卡全文、`congener`/`adjacent` 隐含邻域及 `refs`/`citedBy` 引文脉络 |
| `kb show <编号>` | `engine.getCard` | 输出指定卡片全文、隐含邻域、双向引文链、取代状态及已挂载插件切面 |
| `kb check` | `engine.check` | 输出全库健康与规则检查问题清单 |
| `kb submit [--dry-run]` | `engine.commit` | 从参数或标准输入读取事务操作试运行或正式提交，按结果映射退出码 |

## 验收

- 除参数解析与纯文本格式化外不持有独立业务状态；同一知识库目录下通过 `kb-cli` 与 `kb-server` 读写的结果完全一致。
- Agent 仅凭根目录 `AGENTS.md` 与上述四条命令即可独立完成“线索检索 → 邻域点读 → 试运行预览 → 立卡或取代入库”的完整闭环。
