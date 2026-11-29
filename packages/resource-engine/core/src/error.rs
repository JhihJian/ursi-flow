use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Error codes aligned 1:1 with fs-web HTTP ApiError contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    WorkspaceNotFound,
    WorkspaceNotReady,
    BadRequest,
    NotFound,
    NotDir,
    PathOutsideRoot,
    ForbiddenOrigin,
    Exists,
    Conflict,
    TooLarge,
    Binary,
    GitUnavailable,
    SshUnavailable,
    DeviceNotFound,
    Io,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::WorkspaceNotFound => "workspace_not_found",
            Self::WorkspaceNotReady => "workspace_not_ready",
            Self::BadRequest => "bad_request",
            Self::NotFound => "not_found",
            Self::NotDir => "not_dir",
            Self::PathOutsideRoot => "path_outside_root",
            Self::ForbiddenOrigin => "forbidden_origin",
            Self::Exists => "exists",
            Self::Conflict => "conflict",
            Self::TooLarge => "too_large",
            Self::Binary => "binary",
            Self::GitUnavailable => "git_unavailable",
            Self::SshUnavailable => "ssh_unavailable",
            Self::DeviceNotFound => "device_not_found",
            Self::Io => "io",
        }
    }
}

#[derive(Debug, Clone, Error, Serialize, Deserialize)]
#[error("{message}")]
pub struct ResourceError {
    pub code: ErrorCode,
    pub status: u16,
    pub message: String,
}

impl ResourceError {
    pub fn new(code: ErrorCode, status: u16, message: impl Into<String>) -> Self {
        Self {
            code,
            status,
            message: message.into(),
        }
    }

    pub fn bad_request(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::BadRequest, 400, message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotFound, 404, message)
    }

    pub fn not_dir(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotDir, 400, message)
    }

    pub fn exists(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Exists, 409, message)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Conflict, 409, message)
    }

    pub fn path_outside_root(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::PathOutsideRoot, 403, message)
    }

    pub fn too_large(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::TooLarge, 413, message)
    }

    pub fn binary(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Binary, 415, message)
    }

    pub fn git_unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::GitUnavailable, 503, message)
    }

    pub fn ssh_unavailable(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::SshUnavailable, 503, message)
    }

    pub fn io(status: u16, message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Io, status, message)
    }
}

pub type Result<T> = std::result::Result<T, ResourceError>;
