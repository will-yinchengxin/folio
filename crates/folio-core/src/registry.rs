use serde::Serialize;
use std::path::Path;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocType {
    pub kind: &'static str,
    pub label: &'static str,
    pub extensions: &'static [&'static str],
    pub editable: bool,
    pub supports_sections: bool,
    pub supports_reorder: bool,
    pub default_template: &'static str,
}
impl DocType {
    pub(crate) fn is_markdown(&self) -> bool {
        self.kind == "markdown"
    }
    pub(crate) fn supports_images(&self) -> bool {
        self.is_markdown() || self.kind == "structured-txt"
    }
}

const fn format(
    kind: &'static str,
    label: &'static str,
    extensions: &'static [&'static str],
    sections: bool,
) -> DocType {
    DocType {
        kind,
        label,
        extensions,
        editable: true,
        supports_sections: sections,
        supports_reorder: sections,
        default_template: "",
    }
}
pub static TYPES: [DocType; 3] = [
    format("markdown", "Markdown", &[".md", ".markdown", ".mdx"], true),
    format("structured-txt", "结构化文本", &[".txt"], true),
    format(
        "code",
        "代码与配置",
        &[
            ".json", ".yaml", ".yml", ".toml", ".ini", ".conf", ".cfg", ".sh", ".zsh", ".bash",
            ".sql", ".xml", ".csv", ".log",
        ],
        false,
    ),
];
pub fn extension(name: &str) -> String {
    Path::new(name)
        .extension()
        .and_then(|x| x.to_str())
        .map(|x| format!(".{}", x.to_ascii_lowercase()))
        .unwrap_or_default()
}
pub fn lookup(name: &str) -> Option<&'static DocType> {
    let ext = extension(name);
    TYPES.iter().find(|t| t.extensions.contains(&ext.as_str()))
}
