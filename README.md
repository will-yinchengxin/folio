# Folio · 纸间

[![加入 Folio Discord 社区](https://img.shields.io/badge/Discord-Join%20Folio-5865F2?logo=discord&logoColor=white)][discord]

Folio 是本地文档工作台。把笔记目录挂载进来，就能搜索正文、在阅读和编辑之间切换，并在保存前自动保留旧版本。可写挂载直接使用原文件，也可将目录以只读方式挂载。

[加入 Folio Discord 社区][discord]，在 `#🛟help` 提问，在 `#🧰workflows` 分享笔记用法。中英文都欢迎。

[discord]: https://discord.gg/ZzfFUWAV7Q

![Folio 阅读视图，左侧是文件树，右侧是可定位章节的大纲](docs/folio.png)

左侧活动栏打开文件、标签和回收站，中间以标签页呈现阅读、编辑和同步滚动的分栏视图，右侧检查器显示大纲、反向链接和文档信息。

## 安装到 Mac

从 [GitHub Releases](https://github.com/will-yinchengxin/folio/releases/latest) 下载磁盘映像。文件名中的 `aarch64` 适用于 Apple Silicon，`x64` 适用于 Intel，`universal` 兼容两者。Folio.app 已包含前端和本地服务，双击即可运行，无需安装 Rust、Node.js、Xcode 或单独启动服务。

1. 打开下载的 `.dmg` 文件，把 `Folio.app` 拖入「应用程序」，弹出磁盘映像后双击应用。若直接收到 `Folio.app`，可先将它复制到「应用程序」。
2. 默认打包使用临时签名，未经 Apple 公证。若 macOS 首次打开时提示无法验证开发者，在确认安装包来源可信后，先尝试打开一次，再到「系统设置 → 隐私与安全性」点「仍要打开」，按提示确认。[Apple 的首次打开说明](https://support.apple.com/zh-cn/102445)
3. 全新工作区会创建欢迎文档。用「新建文档」开始写，或用「挂载目录 → 选择文件夹」添加现有笔记。

桌面版默认使用 `~/Library/Application Support/Folio` 作为便携工作区根目录，其中 `notes/` 存放内置笔记，`data/` 保存工作区配置，`backups/` 存放历史快照与回收站。升级时替换应用包即可继续使用该目录。迁移到另一台 Mac 时，还要复制外部挂载目录并保存浏览器或 WebView 中的草稿。[工作区迁移步骤](docs/guide.md#数据目录与迁移)

## 从源码运行与打包

开发需要稳定版 Rust、Node.js 22.12 或更高的 22.x 版本及 npm。桌面开发和分发构建还需要 macOS 和 Xcode Command Line Tools。从仓库根目录运行以下命令。

| 命令 | 用途 |
| --- | --- |
| `./scripts/dev.sh` 或 `./scripts/dev.sh --browser` | 启动 Axum 与 Vite，打开终端打印的含 `?code=` 的一次性链接。刷新或重新打开时需重启脚本获取新链接 |
| `./scripts/dev.sh --tauri` | 构建前端并启动 macOS 原生窗口 |
| `./scripts/package-macos.sh` | 为当前 Rust 工具链的 macOS 架构生成应用包和磁盘映像 |
| `./scripts/package-macos.sh --universal` | 生成兼容 Apple Silicon 和 Intel 的通用包 |

脚本会在缺少 Vite 或当前模式所需的 Tauri CLI 时通过 npm 安装前端依赖。打包脚本会打印 `Folio.app` 和 `Folio.dmg` 的路径。默认在 `target/<target>/release/bundle/` 下，应用包位于 `macos/Folio.app`，磁盘映像位于 `dmg/Folio.dmg`。正式分发可配置 `APPLE_SIGNING_IDENTITY` 和 Tauri 支持的 Apple 凭据进行签名和公证。

## 工作台功能

- **整理**　挂载本机目录，使用文件树、收藏和最近访问。在可写目录中创建、重命名或移动文件与目录，也可从回收站恢复。macOS 桌面版支持在 Finder 中显示文件。
- **查找与关联**　用 `⌘K` 搜索路径、正文或命令，并按目录、类型与标签筛选。Markdown 支持 `#标签`、YAML 标签和 `[[双链]]`，检查器可查看反向链接。
- **阅读与编辑**　用 `⌘1`、`⌘2`、`⌘3` 切换阅读、编辑和分栏。Markdown 支持表格、任务列表、代码高亮、KaTeX 公式和 Mermaid 图表，CodeMirror 支持查找替换、双链补全与粘贴或拖入图片。TXT 与代码和配置文件有各自的阅读排版。
- **保存与分享**　用 `⌘S` 保存。草稿可跨标签切换保留，外部变更可用 Diff 对照，历史快照可预览与恢复。文档可以导出 HTML，或通过系统打印面板保存 PDF。

完整操作和快捷键见[使用指南](docs/guide.md)。

## 架构

`crates/folio-core` 管理文件、挂载、索引、快照和监听。`crates/folio-server` 使用 Axum 提供回环 HTTP API 与 SSE，在浏览器模式下也提供构建后的前端。`web` 是 TypeScript、React、Zustand、Vite 和 CodeMirror 前端。`src-tauri` 使用 Tauri v2 嵌入前端，在随机回环端口启动同一 Rust 服务，并提供原生目录选择与 Finder 定位。

开发、测试与提交说明见[贡献指南](CONTRIBUTING.md)。项目采用 [MIT + NO CLAUDE 许可证（MITNC-1.0）](LICENSE)。
