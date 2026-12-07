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
| `kb --health [--json]` | `engine.status` | 检查本地或远程配置模式（`KB_REPO_URI` / `KB_API_URL`）与连通性 |
| `kb search <查询词> [--limit n] [--json]` | `engine.search` | 输出命中知识卡全文、`congener`/`adjacent` 隐含邻域及 `refs`/`citedBy` 引文脉络 |
| `kb show <编号> [--json]` | `engine.getCard` | 输出指定卡片全文、隐含邻域、双向引文链、取代状态及已挂载插件切面 |
| `kb check [--json]` | `engine.check` | 输出全库健康与规则检查问题清单 |
| `kb submit [--dry-run] [--json]` | `engine.commit` | 从参数或标准输入读取事务操作试运行或正式提交，按结果映射退出码 |

## 关键功能与验收

### 1. 命令行闭环

四条子命令覆盖 Agent 添加知识的完整路径：`search` 找相近卡，`show` 读邻域，`submit --dry-run` 预览拟分配编号与问题清单，`submit` 正式入库。库位置由命令行自行解析，Agent 不需要知道知识库在哪个目录。

#### 验收
- 除参数解析与纯文本格式化外不持有独立业务状态；同一知识库目录下通过 `kb-cli` 与 `kb-server` 读写的结果完全一致。
- Agent 仅凭根目录 `AGENTS.md` 与四条命令即可独立完成“线索检索 → 邻域点读 → 试运行预览 → 立卡或取代入库”的完整闭环。

### 2. Agent skill

交付物包含一份 skill（`skill/kb/SKILL.md`），指导 Agent 用上述命令完成添加知识。skill 只写流程与 ops JSON 写法，不复述规范条文，写卡规范的事实源始终是知识库根目录自动生成的 `AGENTS.md`，两者不形成两份事实。发布时软链到 Agent 的 skills 目录，与命令行一起跟随发布树。

#### 验收
- skill 中的 ops JSON 样例可原样通过 `kb submit --dry-run`。
- skill 对 `relation.kind` 取值与退出码的说明和命令行实际行为一致。
