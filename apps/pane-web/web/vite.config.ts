import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const paneApiTarget = process.env.PANE_WEB_API ?? 'http://127.0.0.1:8101'

export default defineConfig({
  build: { target: 'es2022', chunkSizeWarningLimit: 1000 },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5197,
    strictPort: true,
    proxy: {
      '/api': {
        target: paneApiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4197,
    strictPort: true,
    proxy: {
      '/api': {
        target: paneApiTarget,
        changeOrigin: false,
        ws: true,
      },
    },
  },
})
