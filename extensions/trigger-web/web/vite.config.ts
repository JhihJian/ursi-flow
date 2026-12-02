import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  build: { target: 'es2022' },
  plugins: [react()],
  resolve: {
    dedupe: ['react', 'react-dom'],
  },
  server: {
    host: '0.0.0.0',
    port: 5196,
    strictPort: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 4196,
    strictPort: true,
  },
})
