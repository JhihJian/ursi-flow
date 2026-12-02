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

// ---------- 轨迹索引 ----------

/// 一行的索引。全是数字，过 NAPI 边界不建字符串。
#[napi(object)]
pub struct LineIndex {
    pub line: u32,
    pub start: u32,
    pub end: u32,
    /// `header` `user` `assistant` `toolResult` `system` `compaction` `other`
    pub kind: String,
    pub on_branch: bool,
    pub turn: u32,
    pub at: Option<f64>,
}

#[napi(object)]
pub struct TurnIndex {
    pub turn: u32,
    pub first_line: u32,
    pub last_line: u32,
    pub start: u32,
    pub end: u32,
    pub id: Option<String>,
    pub at: Option<f64>,
}

#[napi(object)]
pub struct TrajectoryIndex {
    /// 扫描时的文件长度。流式传输按它截断。
    pub len: f64,
    pub lines: Vec<LineIndex>,
    pub turns: Vec<TurnIndex>,
}

#[napi(object)]
pub struct Slice {
    pub start: f64,
    pub end: f64,
    pub first_turn: u32,
    pub last_turn: u32,
    pub offset_in_turn: u32,
    pub at_start: bool,
}

/// mmap 一个会话文件建索引。不是 pi 格式返回 null。
#[napi]
pub fn index_trajectory(path: String) -> Result<Option<TrajectoryIndex>> {
    let f = std::fs::File::open(&path).map_err(|e| Error::new(Status::GenericFailure, format!("{e}")))?;
    let m = unsafe { memmap2::Mmap::map(&f) }.map_err(|e| Error::new(Status::GenericFailure, format!("{e}")))?;
    Ok(review_core::index(&m).map(|idx| TrajectoryIndex {
        len: idx.len as f64,
        lines: idx.lines.iter().map(|l| LineIndex {
            line: l.line, start: l.start, end: l.end,
            kind: format!("{:?}", l.kind).to_lowercase(),
            on_branch: l.on_branch, turn: l.turn, at: l.at.map(|v| v as f64),
        }).collect(),
        turns: idx.turns.iter().map(|t| TurnIndex {
            turn: t.turn, first_line: t.first_line, last_line: t.last_line, start: t.start, end: t.end,
            id: t.id.clone(), at: t.at.map(|v| v as f64),
        }).collect(),
    }))
}

/// 从尾端取一个切片。`before` 是上一次的 `start`，第一次传 `len`。
#[napi]
pub fn tail_slice(index: TrajectoryIndex, before: f64, budget: f64) -> Option<Slice> {
    let core = review_core::TrajectoryIndex {
        len: index.len as u64,
        lines: index.lines.iter().map(|l| review_core::LineIndex {
            line: l.line, start: l.start, end: l.end, kind: review_core::LineKind::Other,
            on_branch: l.on_branch, turn: l.turn, at: l.at.map(|v| v as i64),
        }).collect(),
        turns: index.turns.iter().map(|t| review_core::TurnIndex {
            turn: t.turn, first_line: t.first_line, last_line: t.last_line, start: t.start, end: t.end, id: t.id.clone(), at: t.at.map(|v| v as i64),
        }).collect(),
    };
    review_core::tail_slice(&core, before as u64, budget as u64).map(|s| Slice {
        start: s.start as f64, end: s.end as f64, first_turn: s.first_turn, last_turn: s.last_turn,
        offset_in_turn: s.offset_in_turn, at_start: s.at_start,
    })
}
