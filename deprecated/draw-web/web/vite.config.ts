import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

/** 独立预览：页面与接口同源，画布数据与字体都从这个前缀来。 */
const drawApi = process.env.DRAW_WEB_API ?? 'http://127.0.0.1:8100'

export default defineConfig({
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5200,
    strictPort: true,
    proxy: { '/api': { target: drawApi, changeOrigin: false } },
  },
  preview: {
    host: '0.0.0.0',
    port: 4200,
    strictPort: true,
    proxy: { '/api': { target: drawApi, changeOrigin: false } },
  },
  // esbuild 多目标降级 ES2021 逻辑赋值时会弄丢声明，钉到 es2022。
  build: { target: 'es2022', outDir: 'dist', chunkSizeWarningLimit: 4000 },
})
