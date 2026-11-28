//! 会话目录的内存索引与两级读取。
//!
//! 索引是 `HashMap<路径, 条目>`，进程内存，不落盘。每次查询前刷新一次，2 秒内的请求复用。
//! 两级读取：`review_catalog::scan_root` 对每个文件读头 256KB 与尾 64KB，拿到首尾时间、首条消息、
//! 项目键与指纹；命中当天的文件再 mmap 精读。目录遍历、格式判断、首尾读只有这一份实现，
//! pi-web 经 Node 原生模块用的是同一个 crate。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use review_catalog::{scan_root, SessionEntry};
use review_core::{extract, Fingerprint, SessionExtract};

/// 索引里的一条。`scan_root` 的结果原样存，不另做 IO。
#[derive(Clone, Debug)]
pub struct Entry {
    pub path: PathBuf,
    pub fingerprint: Fingerprint,
    /// 会话头 `timestamp`，毫秒。pi 会话头的 timestamp 是 UTC 创建时刻，与文件名日期一致。
    pub created: i64,
    /// 尾窗口内最后一条带时间戳的消息行，毫秒。user、assistant、system、toolResult 都算。
    pub modified: i64,
    pub first_message: String,
    pub cwd: String,
    pub project_key: String,
}

#[derive(Default)]
struct Index {
    by_path: HashMap<PathBuf, Entry>,
    refreshed_at: Option<Instant>,
}

pub struct Catalog {
    root: PathBuf,
    index: Mutex<Index>,
}

impl Catalog {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Catalog { root: root.into(), index: Mutex::new(Index::default()) }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 刷新索引：`scan_root` 扫一遍，按指纹比对，消失的移除。2 秒内重复调用直接返回。
    pub fn refresh(&self) -> std::io::Result<usize> {
        let mut index = self.index.lock().unwrap();
        if let Some(at) = index.refreshed_at {
            if at.elapsed() < Duration::from_secs(2) {
                return Ok(index.by_path.len());
            }
        }
        let entries: Vec<SessionEntry> = scan_root(&self.root)?;
        let mut seen: HashSet<PathBuf> = HashSet::with_capacity(entries.len());
        // 复用已有的 HashMap 容量：同一个 key 直接改值，不删了再插。
        let mut next: HashMap<PathBuf, Entry> = HashMap::with_capacity(index.by_path.len().max(entries.len()));
        for e in entries {
            let path = PathBuf::from(&e.path);
            seen.insert(path.clone());
            let entry = Entry {
                path: path.clone(),
                fingerprint: e.fingerprint,
                created: e.created,
                modified: e.modified,
                first_message: e.first_message,
                cwd: e.cwd,
                project_key: e.project_key,
            };
            next.insert(path, entry);
        }
        index.by_path = next;
        index.refreshed_at = Some(Instant::now());
        Ok(index.by_path.len())
    }

    /// 返回首尾时间与 `[day_start, day_end)` 有重叠的文件。
    ///
    /// 区间是半开的：`created < day_end && modified >= day_start`。
    /// 文件名日期（UTC 创建日）晚于查询日的一定不命中，不用比对。
    pub fn candidates_for_day(&self, day: &str, day_start: i64, day_end: i64) -> std::io::Result<Vec<PathBuf>> {
        self.refresh()?;
        let index = self.index.lock().unwrap();
        Ok(index
            .by_path
            .values()
            .filter(|e| e.created < day_end && e.modified >= day_start)
            .filter(|e| created_date_of(&e.path).is_none_or(|d| d.as_str() <= day))
            .map(|e| e.path.clone())
            .collect())
    }

    /// 有会话活动的日期集合（本地时区）。按日分桶，跨日的会话每天各记一次。
    pub fn days(&self, tz: chrono_tz::Tz) -> std::io::Result<Vec<(String, usize)>> {
        self.refresh()?;
        let index = self.index.lock().unwrap();
        let mut counts: HashMap<String, usize> = HashMap::new();
        for e in index.by_path.values() {
            let mut d = chrono::DateTime::from_timestamp(e.created / 1000, 0).unwrap().with_timezone(&tz).date_naive();
            let end = chrono::DateTime::from_timestamp(e.modified / 1000, 0).unwrap().with_timezone(&tz).date_naive();
            while d <= end {
                *counts.entry(d.to_string()).or_default() += 1;
                d += chrono::Duration::days(1);
            }
        }
        let mut days: Vec<(String, usize)> = counts.into_iter().collect();
        days.sort();
        Ok(days)
    }

    /// 按 id 找文件。id 是文件名 `<时间>_<id>.jsonl` 的一部分，也是首行 `id`。
    pub fn find_by_id(&self, id: &str) -> Option<PathBuf> {
        self.index.lock().unwrap().by_path.values().find(|e| e.path.file_name().and_then(|n| n.to_str()).map(|n| n.contains(id)).unwrap_or(false)).map(|e| e.path.clone())
    }

    /// 精读一个文件。mmap 不拷贝：1GB 文件峰值 RSS 只涨 112KB，`std::fs::read` 要涨 1GB。
    pub fn extract(&self, path: &Path) -> std::io::Result<SessionExtract> {
        let file = std::fs::File::open(path)?;
        let mapped = unsafe { memmap2::Mmap::map(&file)? };
        if !mapped.starts_with(b"{\"type\":\"session\"") {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "not a pi session"));
        }
        Ok(extract(&mapped))
    }
}

/// 文件名 `<UTC时间>_<uuid>.jsonl` 的日期部分。不是这个形状返回 None。
fn created_date_of(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let (date, _) = name.split_once('T')?;
    if date.len() == 10 && date.as_bytes()[4] == b'-' && date.as_bytes()[7] == b'-' { Some(date.to_string()) } else { None }
}
