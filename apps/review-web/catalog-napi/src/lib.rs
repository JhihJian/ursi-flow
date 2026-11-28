//! `review-catalog` 的 Node 原生模块。只做类型转换，不含逻辑。
//!
//! 构建：`cargo build -p review-catalog-napi --release`，产物 `libreview_catalog_napi.so` 复制为
//! `review-catalog.linux-x64-gnu.node` 放到 pi-web 能 require 的地方。

use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;

/// 一个会话的磁盘事实。字段 camelCase，与 pi-web `DiskRow` 对齐。
#[napi(object)]
pub struct SessionEntry {
    pub id: String,
    pub path: String,
    pub cwd: String,
    pub project_key: String,
    pub project_name: String,
    pub project_dir: String,
    pub parent_file: Option<String>,
    pub name: Option<String>,
    pub first_message: String,
    pub created: i64,
    pub modified: i64,
    /// 字节数。f64 是因为 NAPI 不支持 u64。
    pub size: f64,
    pub format: String,
    pub fingerprint: String,
}

/// 扫一个根目录，返回全部 pi 格式会话。
#[napi]
pub fn scan_root(root: String) -> Result<Vec<SessionEntry>> {
    let entries = review_catalog::scan_root(Path::new(&root)).map_err(|e| Error::new(Status::GenericFailure, format!("{e}")))?;
    Ok(entries
        .into_iter()
        .map(|e| SessionEntry {
            id: e.id,
            path: e.path,
            cwd: e.cwd,
            project_key: e.project_key,
            project_name: e.project_name,
            project_dir: e.project_dir,
            parent_file: e.parent_file,
            name: e.name,
            first_message: e.first_message,
            created: e.created,
            modified: e.modified,
            size: e.size as f64,
            format: e.format,
            fingerprint: format!("{}:{}:{}:{}", e.fingerprint.size, e.fingerprint.mtime_ns, e.fingerprint.ctime_ns, tail_hash_hex(&e.fingerprint.tail_hash)),
        })
        .collect())
}

/// 16 字节哈希写成 32 个 hex。pi-web 只拿它做可比较的字符串。
fn tail_hash_hex(hash: &[u8; 16]) -> String {
    hash.iter().map(|b| format!("{b:02x}")).collect()
}
