import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const apiTarget = process.env.WORKLOG_WEB_API ?? 'http://127.0.0.1:8102'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '0.0.0.0',
    port: 5192,
    strictPort: true,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4192,
    strictPort: true,
    proxy: {
      '/api': { target: apiTarget, changeOrigin: false },
    },
  },
  build: {
    target: 'es2022',
    outDir: 'dist',
  },
})
