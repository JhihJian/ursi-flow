import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const routerApiTarget = process.env.ROUTER_WEB_API ?? 'http://127.0.0.1:8099'
const kbApiTarget = process.env.KB_WEB_API ?? 'http://127.0.0.1:8098'

export default defineConfig({
  build: { target: 'es2022' },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5199,
    strictPort: true,
    proxy: {
      '/api/kb-web': {
        target: kbApiTarget,
        changeOrigin: false,
        rewrite: (p) => p.replace(/^\/api\/kb-web/, '/api'),
      },
      '/api': {
        target: routerApiTarget,
        changeOrigin: false,
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4199,
    strictPort: true,
    proxy: {
      '/api/kb-web': {
        target: kbApiTarget,
        changeOrigin: false,
        rewrite: (p) => p.replace(/^\/api\/kb-web/, '/api'),
      },
      '/api': {
        target: routerApiTarget,
        changeOrigin: false,
      },
    },
  },
})
