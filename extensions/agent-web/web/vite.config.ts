import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const piApiTarget = process.env.PI_WEB_API ?? 'http://127.0.0.1:8093'

export default defineConfig({
  build: { target: 'es2022' },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5198,
    strictPort: true,
    proxy: {
      '/api/pi': {
        target: piApiTarget,
        changeOrigin: false,
        rewrite: (path: string) => path.replace(/^\/api\/pi/, ''),
      },
    },
  },
  preview: {
    host: '0.0.0.0',
    port: 4198,
    strictPort: true,
    proxy: {
      '/api/pi': {
        target: piApiTarget,
        changeOrigin: false,
        rewrite: (path: string) => path.replace(/^\/api\/pi/, ''),
      },
    },
  },
})
