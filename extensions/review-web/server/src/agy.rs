//! Agy（Antigravity CLI）会话数据源：只读查询 `conversation_summaries.db` 与 `transcript.jsonl` 头 4KB 缓存。

use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use review_core::{head_created_at_agy, AgyMeta};
use rusqlite::{types::ValueRef, Connection, OpenFlags};

#[derive(Clone, Debug)]
pub struct AgyEntry {
    pub meta: AgyMeta,
    pub path: PathBuf,
    pub created: i64,
    pub modified: i64,
}

/// `(size, mtime_ns, head_created_at)` 缓存，避免每次刷新重读文件头。
pub type HeadCache = HashMap<PathBuf, (u64, u128, Option<i64>)>;

/// 2020-01-01 00:00:00 UTC（毫秒），用于过滤 `0001-01-01` / `1970-01-01` 等零值时间。
const MIN_VALID_TS_MS: i64 = 1_577_836_800_000;

fn parse_sqlite_ts(val: ValueRef<'_>) -> Option<i64> {
    let ms = match val {
        ValueRef::Integer(n) => {
            if n > 10_000_000_000 { Some(n) } else { Some(n * 1000) }
        }
        ValueRef::Real(f) => {
            let n = f as i64;
            if n > 10_000_000_000 { Some(n) } else { Some(n * 1000) }
        }
        ValueRef::Text(bytes) => {
            let s = std::str::from_utf8(bytes).ok()?.trim();
            if s.is_empty() {
                return None;
            }
            if let Ok(dt) = chrono::DateTime::parse_from_rfc3339(s) {
                Some(dt.timestamp_millis())
            } else if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f") {
                Some(naive.and_utc().timestamp_millis())
            } else if let Ok(naive) = chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S") {
                Some(naive.and_utc().timestamp_millis())
            } else {
                None
            }
        }
        _ => None,
    }?;
    (ms >= MIN_VALID_TS_MS).then_some(ms)
}

fn read_head_created_at(path: &Path, cache: &mut HeadCache) -> Option<(Option<i64>, i64)> {
    let meta = std::fs::metadata(path).ok()?;
    let size = meta.len();
    if size == 0 {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let mtime_ms = (mtime_ns / 1_000_000) as i64;

    if let Some(&(c_size, c_mtime, c_created)) = cache.get(path) {
        if c_size == size && c_mtime == mtime_ns {
            return Some((c_created, mtime_ms));
        }
    }

    let mut file = std::fs::File::open(path).ok()?;
    let mut buf = [0u8; 4096];
    let n = file.read(&mut buf).ok()?;
    let created = head_created_at_agy(&buf[..n]);
    cache.insert(path.to_path_buf(), (size, mtime_ns, created));
    Some((created, mtime_ms))
}

/// 扫描 `agy_home` 下的活跃/历史会话（只读 `conversation_summaries.db`）。
/// DB 不存在或读取失败时返回空列表，不阻断 `pi` 会话服务。
pub fn scan_agy(agy_home: &Path, cache: &mut HeadCache) -> Vec<AgyEntry> {
    let db_path = agy_home.join("conversation_summaries.db");
    if !db_path.exists() {
        return Vec::new();
    }
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = Connection::open_with_flags(&db_path, flags) else {
        return Vec::new();
    };
    let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, title, workspace_uris, last_modified_time, last_user_input_time, parent_conversation_id \
         FROM conversation_summaries \
         WHERE killed = 0",
    ) else {
        return Vec::new();
    };
    let Ok(rows) = stmt.query_map([], |row| {
        let id: String = row.get(0)?;
        let title: String = row.get::<_, Option<String>>(1)?.unwrap_or_default();
        let workspace_raw: String = row.get::<_, Option<String>>(2)?.unwrap_or_default();
        let modified_ms = parse_sqlite_ts(row.get_ref(3)?);
        let user_input_ms = parse_sqlite_ts(row.get_ref(4)?);
        let parent_id: String = row.get::<_, Option<String>>(5)?.unwrap_or_default();
        Ok((id, title, workspace_raw, modified_ms, user_input_ms, parent_id))
    }) else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for item in rows.flatten() {
        let (id, title, workspace_raw, modified_ms, user_input_ms, parent_id) = item;
        if id.is_empty() {
            continue;
        }
        let transcript_path = agy_home
            .join("brain")
            .join(&id)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let Some((head_created, file_mtime_ms)) = read_head_created_at(&transcript_path, cache) else {
            continue;
        };

        let workspace_uris: Vec<String> = serde_json::from_str(&workspace_raw).unwrap_or_default();
        let created = head_created.or(user_input_ms).or(modified_ms).unwrap_or(file_mtime_ms);
        let modified = modified_ms.unwrap_or(file_mtime_ms).max(created);

        out.push(AgyEntry {
            meta: AgyMeta {
                id,
                workspace_uris,
                parent_id: if parent_id.is_empty() { None } else { Some(parent_id) },
                title: if title.trim().is_empty() { None } else { Some(title) },
                fallback_created_at: Some(created),
                fallback_modified_at: Some(modified),
            },
            path: transcript_path,
            created,
            modified,
        });
    }
    out
}
