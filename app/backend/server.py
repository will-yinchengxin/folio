"""Loopback HTTP transport, static assets and command-line entry point."""
import argparse
import json
import logging
import os
import secrets
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote

from .security import ConflictError, ForbiddenError, NotFoundError, ValidationError, WorkspaceError, resolve_doc_path
from .service import WorkspaceService
from .fileio import read_bytes

DEFAULT_PORT = 18761
CSP = ("default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; "
       "frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
TYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript",
         ".mjs": "text/javascript", ".svg": "image/svg+xml", ".json": "application/json",
         ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2"}


def read_asset(base, url):
    name = unquote(url.partition("?")[0][1:]) or "index.html"
    web = resolve_doc_path(base, "app/web/index.html", False).is_file()
    rel = ("app/web/" if web else "app/") + name
    path = resolve_doc_path(base, rel)
    if not web and name not in ("index.html", "app.js", "style.css"):
        raise NotFoundError("静态资源不存在。")
    if path.suffix not in TYPES or not path.is_file():
        raise NotFoundError("静态资源不存在。")
    return read_bytes(path), TYPES[path.suffix]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy", CSP)
        super().end_headers()

    def _reply(self, data, status=200, mime="application/json"):
        if not isinstance(data, bytes):
            data = json.dumps(data, ensure_ascii=False, allow_nan=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", mime + "; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def send_error(self, code, message=None, explain=None):
        self._reply(dict(error="无效的 HTTP 请求。", code="HTTP_ERROR", details={}), code)

    def _authorize(self, post):
        if self.headers.get_all("Host") != [self.server.host]:
            raise ForbiddenError("请求主机不正确。")
        if not post:
            return
        tokens = self.headers.get_all("X-Workspace-Token", []) + self.headers.get_all("X-Kiwear", [])
        if (self.headers.get_all("Origin") != [self.server.origin] or len(tokens) != 1
                or not secrets.compare_digest(tokens[0].encode(), self.server.token.encode())):
            raise ForbiddenError("来源或访问令牌无效，请刷新页面。")

    def _body(self):
        lengths = self.headers.get_all("Content-Length", [])
        if (self.headers.get_content_type() != "application/json" or len(lengths) != 1
                or "Transfer-Encoding" in self.headers or not lengths[0].isdecimal()):
            raise ValidationError("请提交带长度的 JSON 请求。")
        size = int(lengths[0])
        if not 0 < size <= 100 * 1024 * 1024:
            raise ValidationError("请求大小无效。")
        return json.loads(self.rfile.read(size).decode("utf-8"))

    def _handle(self, post):
        try:
            self._authorize(post)
            if post:
                return self._reply(self.server.service.dispatch(self.path, self._body()))
            raw, mime = read_asset(self.server.service.manager.base, self.path)
            if mime == "text/html":
                raw = raw.replace(b"__TOKEN__", self.server.token.encode())
            return self._reply(raw, mime=mime)
        except WorkspaceError as exc:
            error = exc
        except (KeyError, ValueError, TypeError, RecursionError):
            error = ValidationError("请检查 JSON 格式及请求参数。")
        except FileNotFoundError:
            error = NotFoundError("文件或目录不存在。")
        except FileExistsError:
            error = ConflictError("已有同名文件或目录。")
        except PermissionError:
            error = ForbiddenError("没有文件访问权限。")
        except OSError:
            logging.exception("工作区读写失败")
            return self._reply(dict(error="无法读写文件，请检查路径、权限和磁盘空间。",
                                    code="IO_ERROR", details={}), 500)
        self._reply(dict(error=str(error), code=error.code, details=error.details), error.status)

    def do_POST(self):
        self._handle(True)

    def do_GET(self):
        self._handle(False)


def create_server(root_dir, port=DEFAULT_PORT, *, token=None, registry=None):
    service = WorkspaceService(root_dir, registry)
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.service = service
    server.token = token or secrets.token_hex(32)
    server.host = f"127.0.0.1:{server.server_port}"
    server.origin = "http://" + server.host
    return server


def main():
    parser = argparse.ArgumentParser(description="Folio · 本地知识库")
    parser.add_argument("port", nargs="?", type=int, help="监听端口（默认 18761，0 自动分配），指定时不打开浏览器")
    parser.add_argument("--no-browser", action="store_true", help="不自动打开浏览器")
    args = parser.parse_args()
    port = DEFAULT_PORT if args.port is None else args.port
    if not 0 <= port <= 65535:
        parser.error("端口必须在 0 到 65535 之间")
    os.umask(0o077)
    try:
        server = create_server(Path(__file__).resolve().parents[2], port)
    except (OSError, WorkspaceError) as exc:
        parser.exit(1, f"Folio 启动失败（端口 {port}）：{exc}\n")
    with server as running:
        print(f"Folio 已启动  {running.origin}", flush=True)
        if args.port is None and not args.no_browser:
            webbrowser.open(running.origin)
        try:
            running.serve_forever()
        except KeyboardInterrupt:
            pass
