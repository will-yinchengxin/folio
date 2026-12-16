import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

const target = 'http://127.0.0.1:18761'

export default defineConfig(({ mode }) => ({
  // Serve fonts as same-origin files under the browser and desktop CSP.
  build: { assetsInlineLimit: 0 },
  plugins: mode === 'test' ? [] : [react()],
  server: {
    host: '127.0.0.1',
    proxy: {
      '/api': {
        target,
        changeOrigin: true,
        configure(proxy) {
          proxy.on('proxyReq', (request, incoming) => {
            // Axum also validates Origin against the server's own port.
            if (incoming.headers.origin) request.setHeader('Origin', target)
          })
        },
      },
    },
  },
  test: { environment: 'jsdom', setupFiles: ['./src/test/setup.ts'] },
}))
