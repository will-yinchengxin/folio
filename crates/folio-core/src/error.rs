use serde::Serialize;
use serde_json::{Value, json};
use std::{fmt, io};

pub type Result<T> = std::result::Result<T, FolioError>;

#[derive(Debug, Serialize)]
pub struct FolioError {
    pub error: String,
    pub code: &'static str,
    pub details: Value,
}

impl FolioError {
    fn new(code: &'static str, msg: impl Into<String>) -> Self {
        Self {
            code,
            error: msg.into(),
            details: json!({}),
        }
    }
    pub fn invalid(msg: impl Into<String>) -> Self {
        Self::new("VALIDATION_ERROR", msg)
    }
    pub fn unauthorized(msg: impl Into<String>) -> Self {
        Self::new("UNAUTHORIZED", msg)
    }
    pub fn too_large(msg: impl Into<String>) -> Self {
        Self::new("PAYLOAD_TOO_LARGE", msg)
    }
    pub fn forbidden(msg: impl Into<String>) -> Self {
        Self::new("FORBIDDEN", msg)
    }
    pub fn missing(msg: impl Into<String>) -> Self {
        Self::new("NOT_FOUND", msg)
    }
    pub fn conflict(msg: impl Into<String>) -> Self {
        Self::new("CONFLICT", msg)
    }
    pub fn io(msg: impl Into<String>) -> Self {
        Self::new("IO_ERROR", msg)
    }
    pub fn stale(version: Option<String>) -> Self {
        Self {
            details: json!({"currentVersion":version}),
            ..Self::conflict("文件已变化，请刷新。")
        }
    }
    pub fn status(&self) -> u16 {
        match self.code {
            "VALIDATION_ERROR" => 400,
            "UNAUTHORIZED" => 401,
            "PAYLOAD_TOO_LARGE" => 413,
            "FORBIDDEN" => 403,
            "NOT_FOUND" => 404,
            "CONFLICT" => 409,
            _ => 500,
        }
    }
}
impl From<io::Error> for FolioError {
    fn from(e: io::Error) -> Self {
        match e.kind() {
            io::ErrorKind::NotFound => Self::missing("文件或目录不存在"),
            io::ErrorKind::AlreadyExists | io::ErrorKind::DirectoryNotEmpty => {
                Self::conflict("目标已存在")
            }
            io::ErrorKind::PermissionDenied => Self::forbidden("没有文件访问权限"),
            _ => Self::io(e.to_string()),
        }
    }
}
impl From<serde_json::Error> for FolioError {
    fn from(e: serde_json::Error) -> Self {
        Self::invalid(e.to_string())
    }
}
impl fmt::Display for FolioError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.error)
    }
}
impl std::error::Error for FolioError {}
