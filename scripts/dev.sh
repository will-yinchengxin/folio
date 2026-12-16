#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' '用法：scripts/dev.sh [--browser | --tauri]' \
    '  --browser  启动 Axum 和 Vite，默认模式，支持前端热更新。' \
    '  --tauri    构建前端并启动 macOS 原生窗口，使用和发布包相同的 WebView Origin。'
}

if [[ $# -gt 1 ]]; then usage >&2; exit 2; fi
mode=${1:---browser}
case "$mode" in
  -h|--help) usage; exit 0 ;;
  --browser|--tauri) ;;
  *) usage >&2; exit 2 ;;
esac

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
export PATH="$HOME/.cargo/bin:$PATH"

if [[ ! -x web/node_modules/.bin/vite || ( $mode == --tauri && ! -x web/node_modules/.bin/tauri ) ]]; then
  npm --prefix web ci
fi

if [[ $mode == --tauri ]]; then
  if [[ $(uname -s) != Darwin ]]; then
    printf '%s\n' 'Folio 桌面开发模式需要 macOS。' >&2
    exit 1
  fi
  if [[ -z ${FOLIO_DATA_DIR:-} && -f data/workspace.json ]]; then
    export FOLIO_DATA_DIR="$root"
  elif [[ -n ${FOLIO_DATA_DIR:-} && $FOLIO_DATA_DIR != /* ]]; then
    export FOLIO_DATA_DIR="$root/$FOLIO_DATA_DIR"
  fi
  export TAURI_APP_PATH="$root/src-tauri" TAURI_FRONTEND_PATH="$root/web"
  exec "$root/web/node_modules/.bin/tauri" dev --no-dev-server
fi

if /usr/bin/curl --silent --connect-timeout 1 --max-time 1 http://127.0.0.1:18761/api/v1/health >/dev/null; then
  printf '%s\n' '端口 18761 已有服务在监听。请释放端口，再启动 Folio 浏览器开发模式。' >&2
  exit 1
fi

npm --prefix web run build
cargo build -p folio-server --bin folio
target_dir=$(cargo metadata --no-deps --format-version 1 | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory')
server_log=$(mktemp)
server_pid=
vite_pid=

cleanup() {
  if [[ -n $vite_pid ]]; then
    kill -TERM "$vite_pid" 2>/dev/null || true
    wait "$vite_pid" 2>/dev/null || true
  fi
  if [[ -n $server_pid ]]; then
    kill -INT "$server_pid" 2>/dev/null || true
    wait "$server_pid" 2>/dev/null || true
  fi
  rm -f -- "$server_log"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Job control preserves SIGINT for the background server's graceful shutdown.
set -m
"$target_dir/debug/folio" --no-browser --web-dir "$root/web/dist" >"$server_log" 2>&1 &
server_pid=$!
for ((attempt=0; attempt<150; attempt++)); do
  if ! kill -0 "$server_pid" 2>/dev/null; then break; fi
  if grep -q 'Folio 已启动' "$server_log"; then break; fi
  sleep 0.2
done
if ! grep -q 'Folio 已启动' "$server_log"; then
  cat "$server_log" >&2
  printf '%s\n' 'Folio 服务启动失败。' >&2
  exit 1
fi

code=$(sed -nE 's|^Folio 已启动  http://127\.0\.0\.1:18761/\?code=([0-9a-f]{64})$|\1|p' "$server_log")
if [[ -z $code ]]; then
  printf '%s\n' '无法读取 Folio 一次性引导码。' >&2
  exit 1
fi

cd "$root/web"
# Keep credentials out of VITE_* variables and client modules. The backend
# consumes the code atomically even for concurrent requests to the dev server.
node --input-type=module <<'JS' &
import { createServer } from 'vite'
import react from '@vitejs/plugin-react'

const origin = 'http://127.0.0.1:5173'
const target = 'http://127.0.0.1:18761'
const server = await createServer({
  configFile: false,
  plugins: [react(), {
    name: 'folio-bootstrap',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const incoming = req.headers.origin
        if (req.headers.host !== '127.0.0.1:5173' ||
            ((req.method === 'POST' || incoming !== undefined) && incoming !== origin)) {
          res.writeHead(403).end()
          return
        }
        res.setHeader('Referrer-Policy', 'strict-origin')
        res.setHeader('Cache-Control', 'no-store')
        if (req.method !== 'GET' && req.url?.startsWith('/?code=')) {
          res.writeHead(405).end()
          return
        }
        next()
      })
    },
    async transformIndexHtml(html, ctx) {
      const path = ctx.originalUrl
      if (!/^\/\?code=[0-9a-f]{64}$/.test(path ?? '')) return html
      const response = await fetch(target + path, { redirect: 'error' })
      const meta = (await response.text()).match(/<meta name="workspace-token" content="[0-9a-f]{64}">/)
      return meta ? html.replace('</head>', meta[0] + '</head>') : html
    },
  }],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true, cors: false,
    proxy: { '/api': {
      target, changeOrigin: true,
      configure(proxy) {
        proxy.on('proxyReq', (request, incoming) => {
          if (incoming.headers.origin === origin) request.setHeader('Origin', target)
        })
      },
    } },
  },
})
await server.listen()
JS
vite_pid=$!
printf 'Folio Vite 开发界面 http://127.0.0.1:5173/?code=%s\n' "$code"
while kill -0 "$server_pid" 2>/dev/null && kill -0 "$vite_pid" 2>/dev/null; do
  sleep 1
done
if ! kill -0 "$server_pid" 2>/dev/null; then
  cat "$server_log" >&2
  wait "$server_pid"
  exit 1
fi
wait "$vite_pid"
