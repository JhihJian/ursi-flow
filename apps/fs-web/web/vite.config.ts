import { fileURLToPath, URL } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** fs-web 独立预览：以 web/ 为 vite root，API 代理到本机 fs-web 服务。 */
const fsApi = `http://${process.env.FS_WEB_HOST ?? '127.0.0.1'}:${process.env.FS_WEB_PORT ?? '8199'}`

export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom'] },
  // 独立预览里「在此打开终端」要落到 tmux-web 独立站点，由 TMUX_WEB_PREVIEW 指定其地址。
  define: { 'process.env.TMUX_WEB_PREVIEW': JSON.stringify(process.env.TMUX_WEB_PREVIEW ?? 'http://127.0.0.1:5193') },
  server: { host: '0.0.0.0', port: 5192, strictPort: true, proxy: { '/api/fs-web': { target: fsApi, changeOrigin: false } } },
  preview: { host: '0.0.0.0', port: 4192, strictPort: true, proxy: { '/api/fs-web': { target: fsApi, changeOrigin: false } } },
  // esbuild 多目标降级 ES2021 逻辑赋值时会弄丢声明（曾致 xterm 崩溃），钉到 es2022。
  build: { target: 'es2022', outDir: 'dist' },
})
