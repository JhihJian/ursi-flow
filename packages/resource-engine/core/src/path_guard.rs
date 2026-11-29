use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{ErrorCode, ResourceError, Result};

/// Validate a single POSIX path segment (matches fs-web's `assertValidSegment`).
pub fn assert_valid_segment(name: &str) -> Result<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
    {
        return Err(ResourceError::bad_request(format!(
            "非法名称：{name:?}"
        )));
    }
    if name.contains('\0') {
        return Err(ResourceError::bad_request("名称包含 NUL 字节"));
    }
    for ch in name.chars() {
        let cp = ch as u32;
        if cp < 0x20 {
            return Err(ResourceError::bad_request(format!(
                "名称包含控制字符：U+{cp:x}"
            )));
        }
    }
    if name.chars().count() > 255 {
        return Err(ResourceError::bad_request("名称超过 255 字符"));
    }
    Ok(())
}

pub fn assert_valid_segments(segments: &[String]) -> Result<()> {
    for seg in segments {
        assert_valid_segment(seg)?;
    }
    Ok(())
}

/// Expand leading `~` or `~/` using `HOME` (or `USERPROFILE`).
pub fn expand_tilde(raw: &str) -> String {
    if raw != "~" && !raw.starts_with("~/") {
        return raw.to_string();
    }
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .unwrap_or_else(|_| "/".to_string());
    if raw == "~" {
        home
    } else {
        format!("{}/{}", home.trim_end_matches('/'), &raw[2..])
    }
}

pub fn map_io_error(err: &std::io::Error, segments: &[String]) -> ResourceError {
    let suffix = if segments.is_empty() {
        String::new()
    } else {
        format!("/{}", segments.join("/"))
    };
    match err.kind() {
        std::io::ErrorKind::NotFound => {
            ResourceError::not_found(format!("路径不存在：{suffix}"))
        }
        std::io::ErrorKind::NotADirectory => {
            ResourceError::not_dir(format!("路径经过的不是目录：{suffix}"))
        }
        std::io::ErrorKind::IsADirectory => {
            ResourceError::bad_request(format!("目标是目录：{suffix}"))
        }
        std::io::ErrorKind::AlreadyExists => {
            ResourceError::exists(format!("已存在同名条目：{suffix}"))
        }
        std::io::ErrorKind::PermissionDenied => {
            ResourceError::io(403, format!("无权限访问：{suffix}"))
        }
        _ => {
            if err.raw_os_error() == Some(20) {
                // ENOTDIR
                return ResourceError::not_dir(format!("路径经过的不是目录：{suffix}"));
            }
            if err.raw_os_error() == Some(21) {
                // EISDIR
                return ResourceError::bad_request(format!("目标是目录：{suffix}"));
            }
            ResourceError::new(ErrorCode::Io, 500, err.to_string())
        }
    }
}

/// Resolve `segments` safely inside `root`, rejecting symlink escapes outside `real_root`.
pub fn resolve_inside_root(root: &str, segments: &[String]) -> Result<(PathBuf, PathBuf)> {
    assert_valid_segments(segments)?;
    let real_root = fs::canonicalize(root).map_err(|e| map_io_error(&e, segments))?;
    let mut candidate = real_root.clone();
    for seg in segments {
        candidate.push(seg);
    }

    let resolved = match fs::canonicalize(&candidate) {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            // Target doesn't exist yet (write/mkdir/rename destination): check its parent directory.
            let parent = candidate
                .parent()
                .ok_or_else(|| ResourceError::bad_request("无效目标路径"))?;
            let file_name = candidate
                .file_name()
                .ok_or_else(|| ResourceError::bad_request("无效目标文件名"))?;
            let real_parent = fs::canonicalize(parent).map_err(|e| map_io_error(&e, segments))?;
            real_parent.join(file_name)
        }
        Err(err) => return Err(map_io_error(&err, segments)),
    };

    if resolved != real_root && !resolved.starts_with(&real_root) {
        return Err(ResourceError::path_outside_root(
            "路径越出 workspace 根目录",
        ));
    }
    Ok((real_root, resolved))
}

pub fn path_to_utf8(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
