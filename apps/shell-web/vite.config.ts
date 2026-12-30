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
const paneWebApi = process.env.PANE_WEB_API ?? 'http://127.0.0.1:8101'
const worklogWebApi = process.env.WORKLOG_WEB_API ?? 'http://127.0.0.1:8102'

const proxy = {
  // 顺序敏感：Vite 按插入顺序首个前缀命中生效，各模块前缀必须排在通用 /api 之前。
  '/api/fs-web': { target: fsApi, changeOrigin: false },
  '/api/worklog': {
    target: worklogWebApi,
    changeOrigin: false,
    rewrite: (path: string) => path.replace(/^\/api\/worklog/, ''),
  },
  '/api/pane': {
    target: paneWebApi,
    changeOrigin: false,
    ws: true,
    rewrite: (path: string) => path.replace(/^\/api\/pane/, ''),
  },
  '/api': { target: todoApi, changeOrigin: false },
}

const dropMonacoHeavyWorkers = {
  name: 'drop-monaco-heavy-workers',
  enforce: 'pre' as const,
  load(id: string) {
    if (/monaco-editor\/esm\/vs\/languages\/features\/(css|typescript)\/register\.js$/.test(id)) {
      return 'export {}'
    }
    return null
  },
}

export default defineConfig({
  plugins: [dropMonacoHeavyWorkers, react()],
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
    // Monaco Editor（file-editor）与工作台主包体积较大，避免无意义的 chunk 体积告警。
    chunkSizeWarningLimit: 5000,
    // 两个页面入口：真实工作台与不依赖后端的骨架预览。
    rollupOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        skeleton: fileURLToPath(new URL('./skeleton.html', import.meta.url)),
      },
    },
  },
})
