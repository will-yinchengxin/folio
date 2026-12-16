"""File format capabilities shared by storage, indexing and clients."""
from dataclasses import dataclass
from pathlib import Path
from typing import Tuple


@dataclass(frozen=True)
class DocType:
    kind: str
    label: str
    extensions: Tuple[str, ...]
    editable: bool
    supports_sections: bool
    supports_reorder: bool
    default_template: str


BUILTINS = (
    DocType("markdown", "Markdown", (".md", ".markdown", ".mdx"), True, True, True, ""),
    DocType("structured-txt", "结构化文本", (".txt",), True, True, True, ""),
    DocType("code", "代码与配置", (
        ".json", ".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg",
        ".sh", ".zsh", ".bash", ".sql", ".xml", ".csv", ".log",
    ), True, False, False, ""),
)


class DocRegistry:
    def __init__(self, types=BUILTINS):
        self.types = tuple(types)
        self.by_ext = {ext.lower(): t for t in self.types for ext in t.extensions}

    def get_doc_type(self, path_or_ext):
        value = str(path_or_ext).lower()
        return self.by_ext.get(value) or self.by_ext.get(Path(value).suffix)

    def is_supported_file(self, path):
        return self.get_doc_type(path) is not None

    def list_doc_types(self):
        return list(self.types)


DEFAULT_REGISTRY = DocRegistry()
get_doc_type = DEFAULT_REGISTRY.get_doc_type
is_supported_file = DEFAULT_REGISTRY.is_supported_file
list_doc_types = DEFAULT_REGISTRY.list_doc_types
