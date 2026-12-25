---
name: draw
description: 用 draw 命令行管理 draw-web 集合与画布，并按 Excalidraw JSON 规范生成架构图、流程图与矩阵计算图。当用户要求在白板中画图、生成 Excalidraw 图表、读取或修改 draw-web 画布时使用。
---

# draw 白板绘图

通过 `draw` 命令行对接 `draw-web` 服务端（默认 `DRAW_WEB_URL=http://192.168.1.136:8095/api/draw-web`，可通过 `--url` 覆盖）。写画布时，Agent 只需构造精简的 Excalidraw 元素 JSON，`draw` 会自动补全运行时必需字段、居中绑定容器文本、同步双向 `boundElements` 并校验引用完整性。

## 工作流（只新建、不覆写）

1. 检查连通性与集合：`draw health` 与 `draw collections list --json`。
2. **禁止直接修改已有画布**（前端自动保存会覆盖后端写入）。如需基于已有画布迭代，先导出原场景到系统临时文件（如 `/tmp/draw-scene.json`，不要放在仓库目录）：
   ```bash
   draw boards show <boardId> --json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8')); require('fs').writeFileSync('/tmp/draw-scene.json', d.scene)"
   ```
3. 在 `/tmp/draw-scene.json` 上修改（或新建场景文件），然后执行校验与试运行：
   ```bash
   draw validate /tmp/draw-scene.json
   draw boards create --collection <colId> --title "标题 (v2)" --scene /tmp/draw-scene.json --dry-run
   ```
4. `[ERROR]` 必须修复，`[WARN]`（如文字超出容器宽度）应调整容器宽高后重验。
5. 校验通过后一律通过导入文件**新建画布**，完成后清理临时文件：
   ```bash
   draw boards create --collection <colId> --title "标题 (v2)" --scene /tmp/draw-scene.json
   rm -f /tmp/draw-scene.json
   ```

## Excalidraw JSON 生成与排版规范

### 1. 精简元素写法

`draw` 会自动补齐 `seed`、`version`、`roughness`、`roundness`、`updated`、`boundElements` 等字段，构造 JSON 时只需关注核心语义字段：

```json
{
  "elements": [
    {
      "id": "q_box",
      "type": "rectangle",
      "x": 100,
      "y": 120,
      "width": 160,
      "height": 64,
      "backgroundColor": "#a5d8ff",
      "strokeColor": "#1971c2"
    },
    {
      "id": "q_txt",
      "type": "text",
      "containerId": "q_box",
      "text": "Query (L x d_k)",
      "fontSize": 16
    },
    {
      "id": "k_box",
      "type": "rectangle",
      "x": 340,
      "y": 120,
      "width": 160,
      "height": 64,
      "backgroundColor": "#b2f2bb",
      "strokeColor": "#2f9e44"
    },
    {
      "id": "k_txt",
      "type": "text",
      "containerId": "k_box",
      "text": "Key^T (d_k x L)",
      "fontSize": 16
    },
    {
      "id": "link_qk",
      "type": "arrow",
      "x": 260,
      "y": 152,
      "points": [[0, 0], [80, 0]],
      "startBinding": { "elementId": "q_box", "focus": 0, "gap": 4 },
      "endBinding": { "elementId": "k_box", "focus": 0, "gap": 4 }
    }
  ]
}
```

### 2. 排版与几何约束

- **容器与文本**：容器内文字用 `type: "text"` 并设置 `containerId` 指向容器 `id`，不要手动算文本坐标，`draw` 会自动居中对齐；容器宽度至少为 `字符估算宽 + 32`，高度至少为 `行数 * fontSize * 1.25 + 24`。
- **间距与网格**：同级节点水平或垂直间距保持 `>= 48px`（推荐 `60px-80px`），对齐到 `20px` 网格方便箭头走直线。
- **箭头 `points`**：`x, y` 是箭头起点坐标，`points` 是相对 `[x, y]` 的偏移量数组，首点必须为 `[0, 0]`，终点的绝对坐标为 `[x + dx, y + dy]`；指向两个框边缘时应留 `4px` 左右的 `gap`。
- **矩阵/向量块画法**：表达矩阵（如 $Q, K, V$ 或注意力权重）时，用连续紧邻的小矩形（如 `24x24`）排成行/列网格，或用带维度标签的大矩形配合 `groupIds` 编组，避免用大量散乱线条手拼。

### 3. 推荐语义配色（Excalidraw 手绘色板）

| 语义角色 | `backgroundColor` | `strokeColor` |
| --- | --- | --- |
| 输入 / Query / 主节点 | `#a5d8ff` | `#1971c2` |
| Key / 中间状态 / 成功 | `#b2f2bb` | `#2f9e44` |
| Value / 权重 / 强调 | `#ffec99` | `#f08c00` |
| Softmax / 归一化 / 输出 | `#eebefa` | `#9c36b5` |
| 损失 / 警告 / 掩码 | `#ffc9c9` | `#e03131` |
| 分组背景 / 容器框 | `#f8f9fa` | `#868e96` |

### 4. 学术论文风格预设（NeurIPS / ICML / LaTeX TikZ 风）

当需要严谨的论文插图或工程架构图时，使用以下参数覆盖默认手绘风格：

- **几何轮廓**：所有图形与箭头设置 `"roughness": 0`、`"roundness": null`（直角矩形，类似 TikZ 节点），主节点与箭头 `"strokeWidth": 1.5`，外层虚线分组框与矩阵小方格用 `"strokeWidth": 1`。
- **字体搭配**：标签与标题使用无衬线字体 `"fontFamily": 2`，数学公式、张量维度与代码标识使用等宽字体 `"fontFamily": 3`，避免手写体（`5`）。
- **低饱和学术色板（IEEE / Nature / TikZ）**：

| 语义角色 | `backgroundColor` | `strokeColor` |
| --- | --- | --- |
| 主文字 / 主框线 | `transparent` | `#1f2937` / `#111827` |
| Attention / Query | `#eef4fb` | `#3b6ea5` |
| FFN / Key | `#eef6f0` | `#3a7d5c` |
| LayerNorm / Residual / Value | `#f8f4ec` | `#9c7232` |
| Softmax / Output | `#f5eff8` | `#784c96` |
| Causal Mask 遮罩格子 | `#e9ecef` | `#adb5bd` |
| 有效注意力渐进蓝（下三角） | `#d0e2f7` / `#7aa7d9` / `#3b6ea5` | `#3b6ea5` / `#1f2937` |
| 虚线分组框（`strokeStyle: "dashed"`） | `#fafbfc` | `#6b7280` |

- **排版细节**：顶部使用规范图题（如 `Figure 1: ...`），残差相加用圆形 `⊕`（`type: "ellipse"`），维度标注紧贴矩阵边缘或箭头旁。

### 5. LaTeX 数学公式（draw-web 扩展能力）

相比原版 Excalidraw，本项目的 `draw-web` 新增了纯矢量 LaTeX 公式渲染与双击回填编辑能力。在画架构图、算法图或推导图时，**凡是数学公式（如注意力公式、损失函数、矩阵乘法等）应优先使用 `type: "formula"`，而不是用纯文本字符拼接近似公式**：

```json
{
  "id": "attn_eq",
  "type": "formula",
  "x": 960,
  "y": 140,
  "latex": "\\mathrm{Attention}(Q, K, V) = \\mathrm{softmax}\\!\\left(\\frac{QK^\\top}{\\sqrt{d_k}} + M\\right)V",
  "exToPx": 10,
  "color": "#1f2937"
}
```

- `draw` CLI 会在校验阶段使用本地 `mathjax-full` 将 `type: "formula"` 编译为纯路径 SVG DataURL 存入 `scene.files`，并转为 `draw-web` 可识别的 `image` 元素（携带 `customData.latex`），在浏览器中支持无损缩放且**双击即可弹出 LaTeX 编辑器修改源码**。
- 可选参数：`exToPx` 控制公式缩放大小（默认 `12`，公式卡片内紧凑排版建议 `9`~`11`），`display` 默认 `true`（行间大公式），`color` 默认 `#1f2937`。
- 如果 LaTeX 语法非法或为空，`draw validate` 会直接报 `[ERROR]` 阻断写入。

### 6. 注意事项

- **严格禁止对已有画布执行 `boards update` 写回场景**：只要浏览器正开着旧画布，任意拖拽或切页都会触发前端自动保存把新内容覆盖回旧版；所有修改必须导出到 `/tmp` 临时文件后通过 `boards create` 新建画布。
- 新建画布后，在浏览器侧边栏刷新或点击新画布即可打开查看，旧画布可由用户在确认无误后手动删除。
