# Folio 前端

从仓库根目录运行 `./scripts/dev.sh --browser`，打开终端打印的一次性链接。脚本启动 Axum 和 Vite，把 API 与事件流转发到本地服务。刷新后需重启脚本获取新链接。无需在环境文件中保存令牌。

浏览器通过首页注入的会话令牌连接服务。桌面版通过 Tauri 的 `get_server_info` 获取端口和令牌。两种入口共用 React 组件、Zustand 状态和 CodeMirror 编辑器。

在 `web/` 中运行 `npm ci` 安装依赖，使用 `npm run typecheck`、`npm test` 和 `npm run build` 验证前端。生产资源输出至 `dist/`。

[开发与测试](../CONTRIBUTING.md) · [操作指南](../docs/guide.md)
