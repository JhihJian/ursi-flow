//! 文件类操作：浏览、列出、读写、重命名、删除、下载。一律限定在「根」之内。

use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{SystemTime, UNIX_EPOCH};

use crate::error::{ResourceError, Result};
use crate::path_guard::{map_io_error, path_to_utf8, resolve_inside_root, resolve_root};
use crate::types::{
    BrowseOutput, DownloadOutput, EntryDto, EntryType, ReadOutput, WriteOptions, WriteOutput,
};

pub(super) const TEXT_LIMIT_BYTES: u64 = 2 * 1024 * 1024;
const DOWNLOAD_LIMIT_BYTES: u64 = 30 * 1024 * 1024;

fn mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

fn entry_from_meta(name: String, meta: &fs::Metadata) -> EntryDto {
    let is_dir = meta.is_dir();
    EntryDto {
        name,
        entry_type: if is_dir { EntryType::Dir } else { EntryType::File },
        size: if is_dir { 0 } else { meta.len() },
        mtime: mtime_ms(meta),
    }
}

// ---------------- 文件 ----------------

/// 路径段不能为空：这几类操作的目标必须是根内的某个条目，而不是根本身。
fn require_segments(segments: &[String], message: &str) -> Result<()> {
    if segments.is_empty() {
        return Err(ResourceError::bad_request(message));
    }
    Ok(())
}

/// 根内某个路径的元数据，错误按路径段映射。
fn metadata_of(abs: &Path, segments: &[String]) -> Result<fs::Metadata> {
    fs::metadata(abs).map_err(|e| map_io_error(&e, segments))
}

/// 路径最后一段的名字，没有则为空串。
fn file_name_of(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// 解析根并确认它是目录。
fn resolve_dir(root: &str) -> Result<PathBuf> {
    let real = resolve_root(root)?;
    if !real.is_dir() {
        return Err(ResourceError::bad_request(format!("不是目录：{}", path_to_utf8(&real))));
    }
    Ok(real)
}

pub fn realize(root: &str) -> Result<String> {
    Ok(path_to_utf8(&resolve_dir(root)?))
}

pub fn browse(root: &str) -> Result<BrowseOutput> {
    let real = resolve_dir(root)?;
    let mut entries = Vec::new();
    for item in fs::read_dir(&real).map_err(|e| map_io_error(&e, &[]))?.flatten() {
        if item.file_type().is_ok_and(|t| t.is_dir()) {
            entries.push(item.file_name().to_string_lossy().into_owned());
        }
    }
    entries.sort();
    Ok(BrowseOutput {
        parent_path: real.parent().map(path_to_utf8),
        real_path: path_to_utf8(&real),
        entries,
    })
}

pub fn create_dir(root: &str, name: &str) -> Result<String> {
    crate::path_guard::assert_valid_segment(name)?;
    let real = resolve_root(root)?;
    let target = real.join(name);
    fs::create_dir(&target).map_err(|e| map_io_error(&e, &[name.to_string()]))?;
    let created = fs::canonicalize(&target).map_err(|e| map_io_error(&e, &[name.to_string()]))?;
    Ok(path_to_utf8(&created))
}

pub fn list(root: &str, segments: &[String]) -> Result<Vec<EntryDto>> {
    let abs = resolve_inside_root(root, segments)?.1;
    let mut entries = Vec::new();
    for item in fs::read_dir(&abs).map_err(|e| map_io_error(&e, segments))?.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        // `DirEntry::metadata` 走 fstatat(dirfd)，比完整路径少一次路径解析。拿不到时（条目在遍历中被删）退回 d_type
        entries.push(match item.metadata() {
            Ok(meta) => entry_from_meta(name, &meta),
            Err(_) => EntryDto {
                name,
                entry_type: if item.file_type().is_ok_and(|t| t.is_dir()) {
                    EntryType::Dir
                } else {
                    EntryType::File
                },
                size: 0,
                mtime: 0.0,
            },
        });
    }
    entries.sort_by(|a, b| {
        (a.entry_type != EntryType::Dir)
            .cmp(&(b.entry_type != EntryType::Dir))
            .then_with(|| a.name.cmp(&b.name))
    });
    Ok(entries)
}

/// 读文件的原始字节，附带 mtime 与大小。校验（根内、普通文件、上限、无 NUL）都在这里。
pub fn read_bytes(root: &str, segments: &[String]) -> Result<(Vec<u8>, f64, u64)> {
    require_segments(segments, "read 需要文件路径")?;
    let abs = resolve_inside_root(root, segments)?.1;
    let meta = metadata_of(&abs, segments)?;
    if !meta.is_file() {
        return Err(ResourceError::bad_request("read 只支持普通文件"));
    }
    if meta.len() > TEXT_LIMIT_BYTES {
        return Err(ResourceError::too_large(format!("文件超过 2MB 编辑上限（{} 字节）", meta.len())));
    }
    let bytes = fs::read(&abs).map_err(|e| map_io_error(&e, segments))?;
    if bytes.contains(&0) {
        return Err(ResourceError::binary("文件含 NUL 字节，按二进制处理，不进编辑器"));
    }
    Ok((bytes, mtime_ms(&meta), meta.len()))
}

pub fn read(root: &str, segments: &[String]) -> Result<ReadOutput> {
    let (bytes, mtime, size) = read_bytes(root, segments)?;
    Ok(ReadOutput {
        content: String::from_utf8_lossy(&bytes).into_owned(),
        mtime,
        size,
    })
}

pub async fn download(root: &str, segments: &[String]) -> Result<DownloadOutput> {
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let meta = metadata_of(&abs, segments)?;
    let base_name = segments
        .last()
        .cloned()
        .or_else(|| real_root.file_name().map(|n| n.to_string_lossy().into_owned()))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "workspace".to_string());

    if meta.is_file() {
        if meta.len() > DOWNLOAD_LIMIT_BYTES {
            return Err(ResourceError::too_large(format!(
                "文件超过 30MB 下载上限（{} 字节）",
                meta.len()
            )));
        }
        let data = fs::read(&abs).map_err(|e| map_io_error(&e, segments))?;
        return Ok(DownloadOutput {
            filename: base_name,
            mime: "application/octet-stream".to_string(),
            data,
        });
    }
    if !meta.is_dir() {
        return Err(ResourceError::bad_request("只支持下载文件或目录"));
    }
    let target_name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ".".to_string());
    let parent = abs.parent().map(Path::to_path_buf).unwrap_or_else(|| abs.clone());
    let out = tokio::task::spawn_blocking(move || {
        std::process::Command::new("tar")
            .args(["-czf", "-", "--", &target_name])
            .current_dir(parent)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output()
    })
    .await
    .map_err(|e| ResourceError::io(500, e.to_string()))?
    .map_err(|e| ResourceError::io(500, format!("启动 tar 打包失败：{e}")))?;
    if !out.status.success() {
        return Err(ResourceError::io(500, "目录打包失败"));
    }
    if out.stdout.len() as u64 > DOWNLOAD_LIMIT_BYTES {
        return Err(ResourceError::too_large(format!(
            "目录归档超过 30MB 下载上限（{} 字节）",
            out.stdout.len()
        )));
    }
    Ok(DownloadOutput {
        filename: format!("{base_name}.tar.gz"),
        mime: "application/gzip".to_string(),
        data: out.stdout,
    })
}

pub fn write(root: &str, segments: &[String], content: &[u8], options: &WriteOptions) -> Result<WriteOutput> {
    require_segments(segments, "write 需要文件路径")?;
    let abs = resolve_inside_root(root, segments)?.1;
    let current_mtime = match fs::metadata(&abs) {
        Ok(meta) => Some(mtime_ms(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(map_io_error(&e, segments)),
    };
    if !options.overwrite {
        match (current_mtime, options.expect_mtime) {
            (Some(_), None) => {
                return Err(ResourceError::conflict("文件已被外部创建，刷新后再保存"));
            }
            (Some(cur), Some(exp)) if (cur - exp).abs() > 0.5 => {
                return Err(ResourceError::conflict("文件已被外部修改（mtime 不一致）"));
            }
            (None, Some(_)) => {
                return Err(ResourceError::conflict("文件已被外部删除，刷新后再保存"));
            }
            _ => {}
        }
    }
    // 原子写：同目录临时文件 + rename
    let parent = abs.parent().ok_or_else(|| ResourceError::bad_request("无效目标目录"))?;
    let base = file_name_of(&abs);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let temp = parent.join(format!(".{base}.ww-tmp-{}-{nonce}", std::process::id()));
    fs::write(&temp, content).map_err(|e| map_io_error(&e, segments))?;
    if let Err(e) = fs::rename(&temp, &abs) {
        let _ = fs::remove_file(&temp);
        return Err(map_io_error(&e, segments));
    }
    let meta = metadata_of(&abs, segments)?;
    Ok(WriteOutput { mtime: mtime_ms(&meta) })
}

pub fn stat(root: &str, segments: &[String]) -> Result<EntryDto> {
    let abs = resolve_inside_root(root, segments)?.1;
    let meta = metadata_of(&abs, segments)?;
    Ok(entry_from_meta(file_name_of(&abs), &meta))
}

pub fn mkdir(root: &str, segments: &[String]) -> Result<EntryDto> {
    require_segments(segments, "mkdir 需要目录名")?;
    let abs = resolve_inside_root(root, segments)?.1;
    fs::create_dir(&abs).map_err(|e| map_io_error(&e, segments))?;
    let meta = metadata_of(&abs, segments)?;
    Ok(entry_from_meta(segments.last().cloned().unwrap_or_default(), &meta))
}

pub fn rename(root: &str, segments: &[String], new_name: &str) -> Result<EntryDto> {
    require_segments(segments, "rename 需要条目路径")?;
    crate::path_guard::assert_valid_segment(new_name)?;
    let abs = resolve_inside_root(root, segments)?.1;
    let mut target_segs = segments[..segments.len() - 1].to_vec();
    target_segs.push(new_name.to_string());
    let target = resolve_inside_root(root, &target_segs)?.1;
    fs::rename(&abs, &target).map_err(|e| map_io_error(&e, segments))?;
    let meta = fs::metadata(&target).map_err(|e| map_io_error(&e, &target_segs))?;
    Ok(entry_from_meta(new_name.to_string(), &meta))
}

pub fn delete(root: &str, segments: &[String]) -> Result<()> {
    require_segments(segments, "不能删除 workspace 根目录")?;
    let abs = resolve_inside_root(root, segments)?.1;
    let meta = metadata_of(&abs, segments)?;
    if meta.is_dir() {
        fs::remove_dir_all(&abs).map_err(|e| map_io_error(&e, segments))
    } else {
        fs::remove_file(&abs).map_err(|e| map_io_error(&e, segments))
    }
}
