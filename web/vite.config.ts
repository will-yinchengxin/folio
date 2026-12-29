import { readFileSync } from 'node:fs'
import type { Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vitest/config'

// Copy the classic script so it can execute synchronously in the head under both CSPs.
const themeInit: Plugin = {
  name: 'folio-theme-init',
  apply: 'build',
  buildStart() {
    this.emitFile({ type: 'asset', fileName: 'assets/theme-init.js', source: readFileSync(new URL('./src/theme-init.js', import.meta.url)) })
  },
  transformIndexHtml(html: string) { return html.replace('/src/theme-init.js', '/assets/theme-init.js') },
}

const target = 'http://127.0.0.1:18761'

export default defineConfig(({ mode }) => ({
  // Serve fonts as same-origin files under the browser and desktop CSP.
  build: {
    assetsInlineLimit: 0,
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (/\/node_modules\/(?:react|react-dom|scheduler)\//.test(id)) return 'react'
          if (id.includes('/node_modules/katex/') && !id.includes('?raw')) return 'katex'
          // Keep the two highlighters behind their own async entry points.
          if (id.includes('/node_modules/highlight.js/')) return 'code-highlight'
          if (/\/node_modules\/(?:rehype-highlight|lowlight)\//.test(id)) return 'markdown-highlight'
        },
      },
    },
  },
  plugins: mode === 'test' ? [] : [themeInit, react()],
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
  test: { environment: 'jsdom', maxWorkers: 4, setupFiles: ['./src/test/setup.ts'] },
}))
