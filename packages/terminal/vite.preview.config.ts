// 组件预览页。只用于开发时看效果，不进 build，不进 typecheck（tsconfig 只 include src/ 与 test/）。
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  root: 'preview',
  plugins: [react()],
  resolve: { dedupe: ['react', 'react-dom'] },
  server: {
    host: '0.0.0.0',
    port: 5176,
    fs: { allow: ['..'] },
  },
})
