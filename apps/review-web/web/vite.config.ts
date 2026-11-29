import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const apiTarget = process.env.REVIEW_WEB_API ?? 'http://127.0.0.1:8097'

export default defineConfig({
  build: { target: 'es2022' },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5197,
    strictPort: true,
    proxy: { '/api': { target: apiTarget, changeOrigin: false } },
  },
  preview: {
    host: '0.0.0.0',
    port: 4197,
    strictPort: true,
    proxy: { '/api': { target: apiTarget, changeOrigin: false } },
  },
})
