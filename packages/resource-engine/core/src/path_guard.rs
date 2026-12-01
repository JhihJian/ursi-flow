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

/// 展开 home 简写：`~`、`~/x` 按本机 `HOME`；`/~`、`/~/x` 是远程位置送到对端的同一写法（位置契约里
/// `ssh://<设备>/~` 原样透传），也按本机 `HOME` 展开。在 `ursi-agent` 里调用时本机就是对端。
pub fn expand_home_shorthand(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed == "/~" || trimmed.starts_with("/~/") {
        expand_tilde(&trimmed[1..])
    } else {
        expand_tilde(trimmed)
    }
}

/// 把进程的工作目录解析成真实路径：展开 `~`、必须是已存在的目录。
///
/// 与 [`resolve_inside_root`] 的区别是这里没有「根」的概念：进程的 cwd 是一个位置，不是「某根下的文件」，
/// 所以不做包含校验。`~` 的展开只在执行的那台机器上有意义，这是远程 home 能被正确解析的唯一地方。
pub fn resolve_cwd(cwd: &str) -> Result<PathBuf> {
    let expanded = expand_home_shorthand(cwd);
    let real = fs::canonicalize(&expanded).map_err(|e| map_io_error(&e, &[]))?;
    let meta = fs::metadata(&real).map_err(|e| map_io_error(&e, &[]))?;
    if !meta.is_dir() {
        return Err(ResourceError::not_dir("进程工作目录必须是目录"));
    }
    Ok(real)
}

pub fn path_to_utf8(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn home_shorthand_expands_local_and_remote_forms() {
        std::env::set_var("HOME", "/home/tester");
        assert_eq!(expand_home_shorthand("~"), "/home/tester");
        assert_eq!(expand_home_shorthand("~/proj"), "/home/tester/proj");
        // 远程位置 ssh://dev/~ 透传到对端是 /~，与 ~ 同义
        assert_eq!(expand_home_shorthand("/~"), "/home/tester");
        assert_eq!(expand_home_shorthand("/~/proj"), "/home/tester/proj");
        // 普通绝对路径原样
        assert_eq!(expand_home_shorthand("/srv/x"), "/srv/x");
        // 不在开头的 ~ 不是简写
        assert_eq!(expand_home_shorthand("/srv/~x"), "/srv/~x");
    }

    #[test]
    fn resolve_cwd_requires_existing_directory() {
        let dir = std::env::temp_dir().join(format!("ursi-cwd-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("f");
        std::fs::write(&file, "x").unwrap();

        let real = resolve_cwd(dir.to_str().unwrap()).unwrap();
        assert!(real.is_dir());

        let err = resolve_cwd(file.to_str().unwrap()).unwrap_err();
        assert_eq!(err.code.as_str(), "not_dir");

        let err = resolve_cwd(dir.join("missing").to_str().unwrap()).unwrap_err();
        assert_eq!(err.code.as_str(), "not_found");

        std::fs::remove_dir_all(&dir).unwrap();
    }
}
