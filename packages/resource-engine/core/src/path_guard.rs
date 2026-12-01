use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{ResourceError, Result};

/// 校验单个路径段：非空、不是 `.`/`..`、不含分隔符、NUL、控制字符，且不超 255 字符。
pub fn assert_valid_segment(name: &str) -> Result<()> {
    if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\']) {
        return Err(ResourceError::bad_request(format!("非法名称：{name:?}")));
    }
    if name.contains('\0') {
        return Err(ResourceError::bad_request("名称包含 NUL 字节"));
    }
    if let Some(cp) = name.chars().find(|c| (*c as u32) < 0x20) {
        return Err(ResourceError::bad_request(format!("名称包含控制字符：U+{:x}", cp as u32)));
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

/// 展开 `~` 与 `~/x`：按本机 `HOME`（或 `USERPROFILE`）。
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
        std::io::ErrorKind::NotFound => ResourceError::not_found(format!("路径不存在：{suffix}")),
        std::io::ErrorKind::NotADirectory => ResourceError::not_dir(format!("路径经过的不是目录：{suffix}")),
        std::io::ErrorKind::IsADirectory => ResourceError::bad_request(format!("目标是目录：{suffix}")),
        std::io::ErrorKind::AlreadyExists => ResourceError::exists(format!("已存在同名条目：{suffix}")),
        std::io::ErrorKind::PermissionDenied => ResourceError::io(403, format!("无权限访问：{suffix}")),
        _ => match err.raw_os_error() {
            // 老内核的 ENOTDIR / EISDIR 不一定映射到 ErrorKind
            Some(20) => ResourceError::not_dir(format!("路径经过的不是目录：{suffix}")),
            Some(21) => ResourceError::bad_request(format!("目标是目录：{suffix}")),
            _ => ResourceError::io(500, err.to_string()),
        },
    }
}

/// 规范化根：展开 `~`、realpath。根是安全边界，每次都验证，不信调用方给的路径。
///
/// realpath 要走一整条 lstat 链，是热路径上最贵的一步。同一个进程里根目录几乎不会换地方，
/// 所以缓存「原始根 → 规范根 + (dev, ino)」，命中时只 `stat` 一次确认 inode 没变。
/// 目录被删了重建、或换成符号链接，inode 就不同，缓存自动失效。
pub fn resolve_root(root: &str) -> Result<PathBuf> {
    use std::sync::Mutex;
    static CACHE: Mutex<Option<std::collections::HashMap<PathBuf, (PathBuf, (u64, u64))>>> = Mutex::new(None);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let raw = PathBuf::from(expand_home_shorthand(root));
        if let Some((real, (dev, ino))) = CACHE.lock().unwrap().as_ref().and_then(|c| c.get(&raw).cloned()) {
            if let Ok(meta) = fs::metadata(&real) {
                if (meta.dev(), meta.ino()) == (dev, ino) {
                    return Ok(real);
                }
            }
        }
        let real = fs::canonicalize(&raw).map_err(|e| map_io_error(&e, &[]))?;
        let meta = fs::metadata(&real).map_err(|e| map_io_error(&e, &[]))?;
        CACHE.lock().unwrap().get_or_insert_with(Default::default).insert(raw, (real.clone(), (meta.dev(), meta.ino())));
        Ok(real)
    }
    #[cfg(not(unix))]
    {
        fs::canonicalize(expand_home_shorthand(root)).map_err(|e| map_io_error(&e, &[]))
    }
}

/// 解析 `segments` 到根内的真实路径，拒绝符号链接跳出根。
///
/// 目标不存在时（write / mkdir / rename 的目的地）只 realpath 它的父目录，再拼上文件名。
pub fn resolve_inside_root(root: &str, segments: &[String]) -> Result<(PathBuf, PathBuf)> {
    assert_valid_segments(segments)?;
    let real_root = resolve_root(root)?;
    let mut candidate = real_root.clone();
    for seg in segments {
        candidate.push(seg);
    }
    let resolved = match fs::canonicalize(&candidate) {
        Ok(p) => p,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            let real_parent = fs::canonicalize(candidate.parent().unwrap_or(&real_root))
                .map_err(|e| map_io_error(&e, segments))?;
            match candidate.file_name() {
                Some(name) => real_parent.join(name),
                None => real_parent,
            }
        }
        Err(err) => return Err(map_io_error(&err, segments)),
    };
    if !resolved.starts_with(&real_root) {
        return Err(ResourceError::path_outside_root("路径越出 workspace 根目录"));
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
    let real = resolve_root(cwd)?;
    if !real.is_dir() {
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
