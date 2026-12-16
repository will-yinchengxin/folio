# 参与 Folio 开发

使用稳定版 Rust、Node.js 22.12 或更高的 22.x 版本及 npm。完整 Rust workspace 包含 Tauri 桌面应用，本地运行桌面开发模式和打包需要 macOS 与 Xcode Command Line Tools。

## 启动开发环境

在仓库根目录运行 `./scripts/dev.sh --browser`。脚本启动 Axum（`127.0.0.1:18761`）与 Vite（`127.0.0.1:5173`）。打开终端输出的 `http://127.0.0.1:5173/?code=…` 一次性链接测试热更新。用 `./scripts/dev.sh --tauri` 测试嵌入式 WebView、原生目录选择和 Finder 定位。调试文件操作时，可将 `FOLIO_DATA_DIR` 指向存放虚构数据的临时工作区根目录。

也可在构建前端后直接运行 Axum，打开服务打印的一次性链接。请勿分享链接或将其写入配置文件。刷新页面后需重启服务获取新链接。

```sh
(cd web && npm ci && npm run build)
cargo run -p folio-server --bin folio -- --no-browser
```

## 代码结构

| 位置 | 职责 |
| --- | --- |
| `crates/folio-core/src/` | 工作区配置、路径和权限校验、原子文件操作、索引、标签与双链、快照、回收站及文件监听 |
| `crates/folio-server/src/` | Axum API、会话鉴权、SSE、静态资源和 `folio` 命令行入口 |
| `src-tauri/src/` | Tauri v2 宿主、嵌入式服务的生命周期、原生目录选择、Finder 定位和 macOS 菜单 |
| `web/src/api/`、`web/src/store/` | HTTP 与桌面运行时适配、事件订阅、工作台状态及草稿 |
| `web/src/components/`、`web/src/features/`、`web/src/styles/` | 工作台组件、阅读和编辑功能、Swiss Ink 样式及主题 |
| `crates/folio-core/src/tests.rs`、`crates/folio-server/tests/http.rs`、`src-tauri/src/lib.rs` | Rust 单元测试、HTTP 集成测试和桌面宿主测试 |
| `web/src/test/` | Vitest 测试与前端样例 |
| `scripts/dev.sh`、`scripts/package-macos.sh` | 本地开发与 macOS 分发构建 |

修改文档格式时，同步检查 Rust 类型注册表及 TypeScript 阅读、编辑和大纲逻辑。修改持久化行为时，覆盖已有工作区的读取、文档 ID 与快照关联，以及重命名或移动时的草稿迁移。对渲染和导出相关变更，验证用户文档内容、链接与附件处理。

## 验证

从仓库根目录执行。由于 Tauri 在 workspace 检查时需要 `web/dist`，请先构建前端。

```sh
(cd web && npm ci && npm run typecheck && npm run build && npm test)
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
bash -n scripts/dev.sh
bash -n scripts/package-macos.sh
git diff --check
git diff --cached --check
```

依赖已缓存时，可给 Clippy 添加 `--offline`。GitHub Actions 在 macOS 构建 Tauri 所需的前端资源并检查 Rust workspace，在 Ubuntu 通过 Node 22 安装锁定依赖、检查类型、构建并运行 Vitest。脚本 job 用 Bash 分别解析两个脚本。

修改原生窗口或分发相关功能时，可用 `./scripts/package-macos.sh` 生成当前架构的 `Folio.app` 和 `Folio.dmg`。用 `--universal` 构建两种 Mac 架构的分发包。安装与数据目录说明见 [README](README.md)。

推送与 Tauri 版本匹配的标签（如 `v0.1.0`）后，GitHub Actions 在三组检查通过后构建 Apple Silicon 安装包，验证签名和磁盘映像，再将 DMG 和 SHA-256 校验文件发布到 GitHub Releases。

## 提交与反馈

根目录使用项目路径白名单，避免收录旧版工作区可能留在根目录的私人文件。添加公开顶层路径或指南时，请检查 `.gitignore` 和暂存区。提交或报告问题时，说明行为变化、复现步骤、预期结果、实际结果和验证命令。附上操作系统及相关工具版本，并删去私人路径、令牌和文档内容。
