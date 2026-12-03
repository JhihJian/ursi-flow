import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const agyApiTarget = process.env.AGY_WEB_API ?? 'http://127.0.0.1:8096'

export default defineConfig({
  build: { target: 'es2022', chunkSizeWarningLimit: 1000 },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5196,
    strictPort: true,
    proxy: {
      '/api': {
        target: agyApiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4196,
    strictPort: true,
    proxy: {
      '/api': {
        target: agyApiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
})
