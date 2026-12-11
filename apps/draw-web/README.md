# draw-web

白板模块：基于 [Excalidraw](https://github.com/excalidraw/excalidraw) 的编辑器，集合管理画布，数据落在工作台自己的 sqlite 库里。

## 结构

```
apps/draw-web/
  server/          零依赖 Node 服务：集合与画布 CRUD、字体素材出口
    src/store.ts   sqlite 库与领域查询（node:sqlite）
    src/routes.ts  /api 路由
    src/server.ts  静态产物托管 + 启动
  web/             工作台模块与独立入口
    src/module.tsx          模块工厂，导出 WorkspaceModule 与 commands
    src/draw-sidebar.tsx    集合分组 + 画布列表 + 右键菜单 + 对话框
    src/draw-workspace.tsx  工作区：状态行 + 编辑器
    src/board-editor.tsx    编辑器分块边界
    src/canvas.tsx          Excalidraw 实例与场景序列化
    src/store.ts            集合/画布清单、选中、保存队列
    src/api.ts              HTTP 客户端
  cli/             draw 命令行与 Agent Skill（集合/画布 CRUD + Excalidraw JSON 校验）
    src/cli.mjs             CLI 入口（~/.local/bin/draw）
    src/scene.mjs           Excalidraw JSON 规范化与校验器
    skill/draw/SKILL.md     Excalidraw JSON 生成与排版规范
```

编辑器单独分块：只有打开画布时才下载 Excalidraw 本体，模块首屏只有列表。

## 开发

```sh
# 服务端（默认 0.0.0.0:8100，库在 ~/.ursi/draw-web/draw.db）
npm run start -w @ursi/draw-web-server

# 独立入口（vite 5200，/api 代理到 8100）
npm run dev -w @ursi/draw-web
# 打开 http://localhost:5200

# 工作台里的入口
npm run dev:shell-web      # http://localhost:5191，切到「白板」profile
```

校验：

```sh
npm run typecheck -w @ursi/draw-web && npm run typecheck -w @ursi/draw-web-server
npm run test:draw-web
```

## 关键约束

- 画布场景由服务端整块保存成 JSON 文本，服务端不解析 Excalidraw 的内部结构，升级场景格式不需要改服务端。
- 保存只有一层防抖（`store.ts` 的保存队列，默认 800ms），编辑器不再另攒一次：两层防抖会在切画布时丢掉最后一段改动。
- 保存队列写盘期间不改 `state.board.scene`。把它写回状态会引发「父级重渲染 → Excalidraw onChange → 再写状态」的死循环。
- 字体前缀在模块工厂创建时写进 `window.EXCALIDRAW_ASSET_PATH`，早于编辑器首次渲染：晚于挂载再设，Excalidraw 已经去外部站点取字体了。
- 集合与画布的唯一事实源是服务端库，前端不缓存第二份副本。

接口与环境变量见 [server/HTTP.md](server/HTTP.md)，功能与验收见 [SPEC.md](SPEC.md)。
