use std::fs;
use std::path::{Component, Path, PathBuf};

use kb_core::{parse_id, validate_file_name};
use serde::{Deserialize, Serialize};

use crate::error::EngineError;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRepoConfig {
    pub location_uri: String,
}

/// Returns `$URSI_HOME` or falls back to `$HOME/.ursi`.
pub fn ursi_home_dir() -> PathBuf {
    if let Ok(val) = std::env::var("URSI_HOME") {
        let trimmed = val.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        if !home.trim().is_empty() {
            return PathBuf::from(home).join(".ursi");
        }
    }
    PathBuf::from("/tmp/.ursi")
}

pub fn kb_web_config_path() -> PathBuf {
    ursi_home_dir().join("kb-web").join("config.json")
}

pub fn idempotency_dir() -> PathBuf {
    ursi_home_dir().join("kb-web").join("idempotency")
}

pub fn load_persisted_location_uri() -> Option<String> {
    let path = kb_web_config_path();
    let content = fs::read_to_string(path).ok()?;
    let cfg: StoredRepoConfig = serde_json::from_str(&content).ok()?;
    Some(cfg.location_uri)
}

pub fn save_persisted_location_uri(location_uri: &str) -> Result<(), EngineError> {
    let path = kb_web_config_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| {
            EngineError::new("E_INTERNAL", format!("无法创建配置目录: {e}"))
        })?;
    }
    let body = serde_json::to_string_pretty(&StoredRepoConfig {
        location_uri: location_uri.to_string(),
    })
    .map_err(|e| EngineError::new("E_INTERNAL", format!("序列化配置失败: {e}")))?;
    fs::write(&path, body).map_err(|e| {
        EngineError::new("E_INTERNAL", format!("写入配置失败: {e}"))
    })?;
    Ok(())
}

/// Strictly validates a `file:///abs/path` location URI and converts it to a `PathBuf`.
pub fn parse_file_uri(uri: &str) -> Result<PathBuf, EngineError> {
    if uri.contains('\0') {
        return Err(EngineError::new(
            "E_INVALID_LOCATION",
            "位置 URI 包含空字节",
        ));
    }
    if !uri.starts_with("file:///") {
        return Err(EngineError::new(
            "E_INVALID_LOCATION",
            format!("位置 URI 必须为本机 file:///abs/path 格式，拒绝: {uri}"),
        ));
    }
    let raw_path = &uri["file://".len()..];
    let decoded = percent_decode(raw_path)?;
    if decoded.contains('\0') {
        return Err(EngineError::new(
            "E_INVALID_LOCATION",
            "解码后的路径包含空字节",
        ));
    }
    if !decoded.starts_with('/') {
        return Err(EngineError::new(
            "E_INVALID_LOCATION",
            format!("位置 URI 必须为绝对路径: {uri}"),
        ));
    }
    let path = PathBuf::from(&decoded);
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(EngineError::new(
                "E_INVALID_LOCATION",
                format!("位置 URI 禁止包含 .. 路径穿越片段: {uri}"),
            ));
        }
    }
    Ok(path)
}

pub fn path_to_file_uri(path: &Path) -> Result<String, EngineError> {
    if !path.is_absolute() {
        return Err(EngineError::new(
            "E_INVALID_LOCATION",
            format!("仅支持绝对路径: {}", path.display()),
        ));
    }
    let s = path.to_str().ok_or_else(|| {
        EngineError::new("E_INVALID_LOCATION", "路径不是有效的 UTF-8 字符串")
    })?;
    if s.contains('\0') {
        return Err(EngineError::new("E_INVALID_LOCATION", "路径包含空字节"));
    }
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err(EngineError::new(
                "E_INVALID_LOCATION",
                "路径禁止包含 .. 片段",
            ));
        }
    }
    Ok(format!("file://{s}"))
}

fn percent_decode(input: &str) -> Result<String, EngineError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(EngineError::new(
                    "E_INVALID_LOCATION",
                    "位置 URI 包含不完整的百分号编码",
                ));
            }
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).map_err(|_| {
                EngineError::new("E_INVALID_LOCATION", "位置 URI 百分号编码非法")
            })?;
            let val = u8::from_str_radix(hex, 16).map_err(|_| {
                EngineError::new("E_INVALID_LOCATION", "位置 URI 百分号编码非法")
            })?;
            out.push(val);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|_| EngineError::new("E_INVALID_LOCATION", "位置 URI 不是有效的 UTF-8"))
}

/// Checks whether a file name is reserved by the microkernel and forbidden for plugins.
pub fn is_kernel_reserved_file(file_name: &str) -> bool {
    if file_name.is_empty() || file_name.starts_with('.') {
        return true;
    }
    if file_name.contains('/') || file_name.contains('\\') || file_name.contains('\0') || file_name.contains("..") {
        return true;
    }
    let lower = file_name.to_lowercase();
    if matches!(lower.as_str(), "kb.config.json" | "agents.md" | "readme.md") {
        return true;
    }
    if extract_card_id_from_filename(file_name).is_some() {
        return true;
    }
    false
}

/// Extracts a valid card ID prefix if `file_name` is `{id}-{title}.md` or `{id}.md`.
pub fn extract_card_id_from_filename(file_name: &str) -> Option<String> {
    let stem = file_name.strip_suffix(".md").or_else(|| {
        // Also match `.MD` case-insensitively to prevent bypassing reservation.
        let lower = file_name.to_lowercase();
        if lower.ends_with(".md") {
            Some(&file_name[..file_name.len() - 3])
        } else {
            None
        }
    })?;
    let id_part = match stem.split_once('-') {
        Some((prefix, _)) => prefix,
        None => stem,
    };
    if parse_id(id_part).is_some() {
        Some(id_part.to_string())
    } else {
        None
    }
}

/// Resolves a single file inside `repo_dir`, rejecting traversal and symlink escape.
pub fn resolve_safe_repo_file(repo_dir: &Path, file_name: &str) -> Result<PathBuf, EngineError> {
    validate_file_name(file_name)?;
    let canon_repo = fs::canonicalize(repo_dir).map_err(|e| {
        EngineError::new(
            "E_INVALID_LOCATION",
            format!("无法定位知识库目录 {}: {e}", repo_dir.display()),
        )
    })?;
    let candidate = canon_repo.join(file_name);
    if let Ok(meta) = fs::symlink_metadata(&candidate) {
        if meta.file_type().is_symlink() {
            let target = fs::canonicalize(&candidate).map_err(|_| {
                EngineError::new(
                    "E_PATH_ESCAPE",
                    format!("禁止访问悬空或越界符号链接: {file_name}"),
                )
            })?;
            if !target.starts_with(&canon_repo) {
                return Err(EngineError::new(
                    "E_PATH_ESCAPE",
                    format!("检测到符号链接越界逃逸: {file_name}"),
                ));
            }
        }
        let canon_target = fs::canonicalize(&candidate).map_err(|e| {
            EngineError::new("E_INTERNAL", format!("校验文件路径失败: {e}"))
        })?;
        if !canon_target.starts_with(&canon_repo) {
            return Err(EngineError::new(
                "E_PATH_ESCAPE",
                format!("文件路径逃逸仓库根目录: {file_name}"),
            ));
        }
    }
    Ok(candidate)
}
