import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** 
 * 组合縫：todo-web 源码内部用 `@/` 引自身模块，宿主编译它时沿用同一别名。
 * 模块入口由 npm workspace 包 exports 解析（@ursi/todo-web、@ursi/fs-web），不再逐一设别名。
 */
const todoSrc = fileURLToPath(new URL('../todo-web/web/src', import.meta.url))
/** todo-web 的同源 API。 */
const todoApi = process.env.TODO_WEB_API ?? 'http://127.0.0.1:8090'
/** fs-web 的同源 API。 */
const fsApi = `http://${process.env.FS_WEB_HOST ?? '127.0.0.1'}:${process.env.FS_WEB_PORT ?? '8199'}`
/** tmux-web（目录 apps/tmux-web）的同源 API；前缀在代理层重写，服务端路由保持 /api 不动。 */
const tmuxApi = process.env.TMUX_WEB_API ?? 'http://127.0.0.1:8091'
/** 沙箱 Gateway 控制台（server.mjs，含 HTTP Basic 认证代理）。 */
const sbxApi = process.env.SBX_WEB_API ?? 'http://127.0.0.1:4180'
/** flow-web 的同源 API；前缀在代理层重写，服务端路由保持 /api 不动。 */
const flowApi = process.env.FLOW_WEB_API ?? 'http://127.0.0.1:8094'
/** Pi Web（配置、对话运行时、会话浏览）；模块前缀剥掉后，服务端路由保持 /api 不动。 */
const piWebApi = process.env.PI_WEB_API ?? 'http://127.0.0.1:8093'
/** Agy Web（Antigravity CLI 活跃会话遥测、无头任务与 TUI 终端桥）。 */
const agyWebApi = process.env.AGY_WEB_API ?? 'http://127.0.0.1:8096'
/** review-web 的只读接口；前缀剥掉后回到服务端的 /api。 */
const reviewApi = process.env.REVIEW_WEB_API ?? 'http://127.0.0.1:8097'
/** kb-web 知识库把关台接口；前缀剥掉后回到服务端的 /api。 */
const kbApi = process.env.KB_WEB_API ?? 'http://127.0.0.1:8098'
/** router-web 任务路由与把关台接口；前缀剥掉后回到服务端的 /api。 */
const routerApi = process.env.ROUTER_WEB_API ?? 'http://127.0.0.1:8099'

const proxy = {
  // 顺序敏感：Vite 按插入顺序首个前缀命中生效，各模块前缀必须排在通用 /api 之前。
  '/api/fs-web': { target: fsApi, changeOrigin: false },
  '/api/kb-web': {
    target: kbApi,
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api\/kb-web/, '/api'),
  },
  '/api/router-web': {
    target: routerApi,
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api\/router-web/, '/api'),
  },
  '/api/tmux-web': {
    target: tmuxApi,
    changeOrigin: false,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/api\/tmux-web/, '/api'),
  },
  '/api/flow-web': {
    target: flowApi,
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api\/flow-web/, '/api'),
  },
  '/api/pi': {
    target: piWebApi,
    changeOrigin: false,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/api\/pi/, ''),
  },
  '/api/agy': {
    target: agyWebApi,
    changeOrigin: false,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/api\/agy/, ''),
  },
  '/api/review': {
    target: reviewApi,
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api\/review/, '/api'),
  },
  '/sbx': {
    target: sbxApi,
    changeOrigin: false,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/sbx/, ''),
  },
  '/api': { target: todoApi, changeOrigin: false },
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    // `@/` 是 todo-web 源码内部的别名，宿主编译时保持一致解析。
    alias: [
      { find: /^@\//, replacement: `${todoSrc}/` },
    ],
    dedupe: ['react', 'react-dom'],
  },
  server: { host: '0.0.0.0', port: 5191, strictPort: true, proxy },
  preview: { host: '0.0.0.0', port: 4191, strictPort: true, proxy },
  build: {
    // esbuild 多目标降级 ES2021 逻辑赋值时会弄丢声明（曾致 xterm 崩溃），钉到 es2022。
    target: 'es2022',
    outDir: 'dist',
    // 两个页面入口：真实工作台与不依赖后端的骨架预览。
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        skeleton: fileURLToPath(new URL('./skeleton.html', import.meta.url)),
      },
    },
  },
})
