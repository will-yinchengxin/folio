#!/usr/bin/env bash
set -euo pipefail

usage() {
  printf '%s\n' '用法：scripts/package-macos.sh [--universal]' \
    '  默认构建当前 Rust 工具链的 macOS 架构。' \
    '  --universal 同时支持 Apple Silicon 和 Intel，缺少的 Rust target 会由 rustup 下载。' \
    '  构建需要 Xcode Command Line Tools、Rust 和 Node.js。' \
    '  对外发布可通过 APPLE_SIGNING_IDENTITY 和 Tauri 支持的 Apple 凭据签名及公证。'
}

if [[ $# -gt 1 ]]; then usage >&2; exit 2; fi
case "${1:-}" in
  -h|--help) usage; exit 0 ;;
  --universal|'') ;;
  *) usage >&2; exit 2 ;;
esac
if [[ $(uname -s) != Darwin ]]; then
  printf '%s\n' 'Folio 的 .app 与 .dmg 需要在 macOS 上构建。' >&2
  exit 1
fi

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
cd "$root"
export PATH="$HOME/.cargo/bin:$PATH"

host=$(rustc -vV | sed -n 's/^host: //p')
target=$host
case "$host" in
  aarch64-apple-darwin) arch=aarch64 ;;
  x86_64-apple-darwin) arch=x64 ;;
  *) printf '不支持的 macOS Rust 工具链 %s\n' "$host" >&2; exit 1 ;;
esac
if [[ ${1:-} == --universal ]]; then
  rustup target add aarch64-apple-darwin x86_64-apple-darwin
  target=universal-apple-darwin
  arch=universal
fi

if [[ ! -x web/node_modules/.bin/vite || ! -x web/node_modules/.bin/tauri ]]; then
  npm --prefix web ci
fi
export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
export TAURI_APP_PATH="$root/src-tauri" TAURI_FRONTEND_PATH="$root/web"

# Tauri runs beforeBuildCommand to refresh web/dist before embedding it.
"$root/web/node_modules/.bin/tauri" build --ci --target "$target" --bundles app,dmg

target_dir=$(cargo metadata --no-deps --format-version 1 | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).target_directory')
version=$(node -p 'require("./src-tauri/tauri.conf.json").version')
bundle="$target_dir/$target/release/bundle"
app="$bundle/macos/Folio.app"
disk_image="$bundle/dmg/Folio_${version}_${arch}.dmg"
if [[ ! -d $app || ! -f $disk_image ]]; then
  printf 'Tauri 产物路径与预期不符。请检查 %s\n' "$bundle" >&2
  exit 1
fi
cp -f -- "$disk_image" "$bundle/dmg/Folio.dmg"

printf '应用包     %s\n磁盘映像   %s\n' "$app" "$bundle/dmg/Folio.dmg"
printf '%s\n' '打开磁盘映像后，把 Folio.app 拖到「应用程序」。'
if [[ $APPLE_SIGNING_IDENTITY == - ]]; then
  printf '%s\n' '当前包使用临时签名。另一台 Mac 若首次打开时拦截，请尝试打开一次，再到「系统设置 → 隐私与安全性」选择「仍要打开」。'
fi
