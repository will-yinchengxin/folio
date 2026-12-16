# 参与 Folio 开发

请先按 [README](README.md) 启动本地服务。调试文件操作时，使用临时目录和虚构数据。报告问题请附上操作系统、Python 和浏览器版本、复现步骤、期望与实际结果。请删除路径、令牌和私人文档内容。

## 代码结构

| 位置 | 职责 |
| --- | --- |
| `app/server.py` | 保留直接运行脚本的入口 |
| `app/backend/server.py` | 命令行、回环 HTTP 服务、请求校验和静态资源 |
| `app/backend/service.py` | 分派 API 请求，协调存储、索引和偏好，兼容旧接口 |
| `app/backend/workspace.py`、`security.py` | 工作区配置、挂载权限和路径校验 |
| `app/backend/storage.py`、`fileio.py`、`history.py` | 文档与目录操作、原子写入、快照和差异比较 |
| `app/backend/registry.py`、`indexer.py` | 文件类型、目录树和全文搜索 |
| `app/web/core/` | API 客户端、应用状态、浏览器草稿 |
| `app/web/parsers/` | 不依赖 DOM 的解析器与文本变换 |
| `app/web/ui/`、`app/web/styles/` | 页面交互、渲染与主题 |
| `tests/` | Python 集成测试、Node.js 测试和固定样例 |

新增文档格式时，请同步检查后端类型注册表和前端解析器注册表。变更持久化格式时，覆盖旧配置重新加载、文档 ID 和历史关联。处理用户内容时沿用 DOM 文本节点和 URL 校验，保留严格的内容安全策略。

## 验证与提交

```sh
python3 -m unittest discover -s tests -v
node --test tests/*.mjs
git diff --cached --check
git diff --cached --stat
```

后端测试将读写限制在临时目录。前端解析和渲染测试共享 `tests/fixtures/guide.md`，不依赖用户笔记或项目文档的标题数量。涉及界面的修改，请在浏览器中验证新建、编辑、保存和刷新后的内容。

根目录采用 Git 白名单，以免收录旧版工作区的个人文件。添加新的顶层项目文件或公开指南时，请同步更新 `.gitignore` 并核对实际提交清单。每个 PR 请说明解决的问题、行为变化和验证结果。
