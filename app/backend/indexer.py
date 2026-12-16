"""Bounded scans and line-oriented search over a common document tree."""
import re
from pathlib import Path

from .registry import DEFAULT_REGISTRY
from .security import (
    ValidationError, ignored_dir, ignored_file, resolve_doc_path, root_online, validate_component,
)
from .fileio import decode, read_bytes

SEARCH_BYTES = 2 * 1024 * 1024
HEADING = re.compile(r"^\s*(?:#{7,}|#{1,6}\s+)(.*)$")


def natural_key(path):
    return [int(token) if token.isdecimal() else token
            for token in re.split(r"(\d+)", path.name.casefold())]


def iter_files(nodes):
    for node in nodes:
        if node["type"] == "file":
            yield node
        else:
            yield from iter_files(node["children"])


class WorkspaceIndexer:
    def __init__(self, registry=DEFAULT_REGISTRY, max_files=5000):
        self.registry = registry
        self.max_files = max_files

    def build_tree(self, roots):
        trees = []
        for root in roots:
            tree = dict(root, rootId=root["id"], type="root", children=[], exists=root_online(root),
                        fileCount=0, folderCount=0, truncated=False)
            if tree["exists"]:
                self._scan(Path(root["path"]), tree, tree["children"], 0)
            trees.append(tree)
        return trees

    def _scan(self, folder, tree, children, depth):
        if depth >= 128:
            tree["truncated"] = True
            return
        dirs, files = [], []
        try:
            for path in folder.iterdir():
                try:
                    validate_component(path.name)
                    if path.is_symlink() or (depth == 0 and ignored_file(path.name, tree["builtin"])):
                        continue
                    if path.is_dir():
                        if not ignored_dir(path.name, tree["builtin"]):
                            dirs.append(path)
                    elif self.registry.is_supported_file(path) and path.is_file():
                        files.append(path)
                except (OSError, ValidationError):
                    continue
        except OSError:
            if not depth:
                tree["exists"] = False
            else:
                tree["truncated"] = True
            return

        for path in sorted(dirs, key=natural_key):
            if tree["folderCount"] >= self.max_files or tree["fileCount"] >= self.max_files:
                tree["truncated"] = True
                break
            tree["folderCount"] += 1
            node = dict(type="folder", name=path.name, relPath=path.relative_to(tree["path"]).as_posix(),
                        rootId=tree["id"], children=[])
            children.append(node)
            self._scan(path, tree, node["children"], depth + 1)
        for path in sorted(files, key=natural_key):
            if tree["fileCount"] >= self.max_files:
                tree["truncated"] = True
                break
            rel = path.relative_to(tree["path"]).as_posix()
            tree["fileCount"] += 1
            children.append(dict(type="file", name=path.name, rootId=tree["id"], relPath=rel,
                                 docId=tree["id"] + ":" + rel, ext=path.suffix.lower(),
                                 kind=self.registry.get_doc_type(path).kind))

    @staticmethod
    def _match(tree, node, words, limit):
        folded = node["relPath"].casefold()
        missing = {word for word in words if word not in folded}
        filename_match = not missing
        try:
            path = resolve_doc_path(tree["path"], node["relPath"], False, builtin=tree["builtin"])
            text = decode(read_bytes(path, SEARCH_BYTES))
        except (OSError, ValidationError):
            text = ""
        body = text.casefold()
        if any(word not in body for word in missing):
            return None
        matches, count, title = [], 0, ""
        for number, line in enumerate(text.split("\n"), 1):
            heading = HEADING.match(line)
            if heading:
                candidate = heading.group(1).strip("-#= \t")
                if candidate:
                    title = candidate
            folded_line = line.casefold()
            if any(word in folded_line for word in words):
                count += 1
                if len(matches) < limit:
                    matches.append(dict(lineNumber=number, line=line[:1000], sectionTitle=title[:256]))
        return dict(node, rootName=tree["name"], filenameMatch=filename_match,
                    matchCount=count or 1, matches=matches)

    def search_workspace(self, roots, query, root_id=None, kind=None, ext=None,
                         max_docs=60, max_matches_per_doc=8):
        if not isinstance(query, str) or any(
                f is not None and not isinstance(f, str) for f in (root_id, kind, ext)):
            raise ValidationError("搜索条件必须是文本。")
        words = set(query.casefold().split())
        result = dict(query=query, totalDocs=0, totalMatches=0, truncated=False, results=[])
        if not words:
            return result
        if ext:
            ext = "." + ext.lower().lstrip(".")
        selected = [r for r in roots if not root_id or r["id"] == root_id]
        for tree in self.build_tree(selected):
            result["truncated"] |= tree["truncated"]
            for node in iter_files(tree["children"]):
                if (kind and kind != node["kind"]) or (ext and ext != node["ext"]):
                    continue
                match = self._match(tree, node, words, max_matches_per_doc)
                if match:
                    result["totalDocs"] += 1
                    result["totalMatches"] += match["matchCount"]
                    if len(result["results"]) < max_docs:
                        result["results"].append(match)
                    if result["totalDocs"] > max_docs or match["matchCount"] > max_matches_per_doc:
                        result["truncated"] = True
        return result


_default_indexer = WorkspaceIndexer()
build_tree = _default_indexer.build_tree
search_workspace = _default_indexer.search_workspace
