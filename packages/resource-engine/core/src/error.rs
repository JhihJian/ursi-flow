use serde::{Deserialize, Serialize};
use thiserror::Error;

/// 错误码与 fs-web HTTP ApiError 契约一一对应。`as_str` 给 N-API 层用，serde 的 snake_case 给 bincode 与 JSON 用。
macro_rules! error_codes {
    ($($name:ident => $code:literal),* $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
        #[serde(rename_all = "snake_case")]
        pub enum ErrorCode { $($name),* }
        impl ErrorCode {
            pub fn as_str(self) -> &'static str {
                match self { $(Self::$name => $code),* }
            }
        }
    };
}

error_codes! {
    WorkspaceNotFound => "workspace_not_found",
    WorkspaceNotReady => "workspace_not_ready",
    BadRequest => "bad_request",
    NotFound => "not_found",
    NotDir => "not_dir",
    PathOutsideRoot => "path_outside_root",
    ForbiddenOrigin => "forbidden_origin",
    Exists => "exists",
    Conflict => "conflict",
    TooLarge => "too_large",
    Binary => "binary",
    GitUnavailable => "git_unavailable",
    SshUnavailable => "ssh_unavailable",
    DeviceNotFound => "device_not_found",
    Io => "io",
}

#[derive(Debug, Clone, Error, Serialize, Deserialize)]
#[error("{message}")]
pub struct ResourceError {
    pub code: ErrorCode,
    pub status: u16,
    pub message: String,
}

macro_rules! ctor {
    ($($fn_name:ident($code:ident, $status:literal)),* $(,)?) => {
        $(pub fn $fn_name(message: impl Into<String>) -> Self {
            Self::new(ErrorCode::$code, $status, message)
        })*
    };
}

impl ResourceError {
    pub fn new(code: ErrorCode, status: u16, message: impl Into<String>) -> Self {
        Self { code, status, message: message.into() }
    }

    ctor! {
        bad_request(BadRequest, 400),
        not_found(NotFound, 404),
        not_dir(NotDir, 400),
        exists(Exists, 409),
        conflict(Conflict, 409),
        path_outside_root(PathOutsideRoot, 403),
        too_large(TooLarge, 413),
        binary(Binary, 415),
        git_unavailable(GitUnavailable, 503),
        ssh_unavailable(SshUnavailable, 503),
    }

    pub fn io(status: u16, message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Io, status, message)
    }
}

pub type Result<T> = std::result::Result<T, ResourceError>;
