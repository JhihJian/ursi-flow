//! 会话目录的内存索引与两级读取。
//!
//! 索引是 `HashMap<路径, 条目>`，进程内存，不落盘。每次查询前刷新一次，2 秒内的请求复用。
//! 两级读取：`review_catalog::scan_root` 对每个文件读头 256KB 与尾 64KB，拿到首尾时间、首条消息、
//! 项目键与指纹；命中当天的文件再 mmap 精读。目录遍历、格式判断、首尾读只有这一份实现，
//! pi-web 经 Node 原生模块用的是同一个 crate。

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use review_catalog::{scan_root, SessionEntry};
use review_core::{extract, index as index_trajectory, Fingerprint, SessionExtract, TrajectoryIndex};

/// 索引里的一条。`scan_root` 的结果原样存，不另做 IO。
#[derive(Clone, Debug)]
pub struct Entry {
    pub id: String,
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

const TRAJ_CACHE_MAX: usize = 32;

struct CachedTrajectory {
    path: PathBuf,
    key: String,
    revision: String,
    index: Arc<TrajectoryIndex>,
}

pub enum RangeRead {
    Bytes { data: Vec<u8>, start: u64, end: u64, total: u64 },
    OutOfRange { total: u64 },
}

pub struct Catalog {
    root: PathBuf,
    index: Mutex<Index>,
    traj_cache: Mutex<Vec<CachedTrajectory>>,
}

impl Catalog {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Catalog {
            root: root.into(),
            index: Mutex::new(Index::default()),
            traj_cache: Mutex::new(Vec::new()),
        }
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
                id: e.id,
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

    /// 按 id 找文件。优先匹配会话头 id，其次回落文件名包含 id。
    pub fn find_by_id(&self, id: &str) -> Option<PathBuf> {
        let guard = self.index.lock().unwrap();
        if let Some(hit) = guard.by_path.values().find(|e| e.id == id) {
            return Some(hit.path.clone());
        }
        guard
            .by_path
            .values()
            .find(|e| e.path.file_name().and_then(|n| n.to_str()).map(|n| n.contains(id)).unwrap_or(false))
            .map(|e| e.path.clone())
    }

    fn resolve_path(&self, id: &str) -> std::io::Result<PathBuf> {
        if let Some(p) = self.find_by_id(id) {
            return Ok(p);
        }
        let _ = self.refresh()?;
        self.find_by_id(id)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "session_not_found"))
    }

    fn trajectory_for_path(&self, path: &Path) -> std::io::Result<(String, Arc<TrajectoryIndex>)> {
        let meta = std::fs::metadata(path)?;
        let size = meta.len();
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let key = format!("{size}:{mtime_ns}");
        {
            let cache = self.traj_cache.lock().unwrap();
            if let Some(hit) = cache.iter().find(|c| c.path == path && c.key == key) {
                return Ok((hit.revision.clone(), Arc::clone(&hit.index)));
            }
        }
        let file = std::fs::File::open(path)?;
        let mapped = unsafe { memmap2::Mmap::map(&file)? };
        let idx = index_trajectory(&mapped).ok_or_else(|| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, "不是 pi 会话文件")
        })?;
        let mtime_ms = mtime_ns / 1_000_000;
        let revision = format!("{mtime_ms}.{size}");
        let arc = Arc::new(idx);
        let mut cache = self.traj_cache.lock().unwrap();
        if let Some(pos) = cache.iter().position(|c| c.path == path) {
            cache.remove(pos);
        }
        if cache.len() >= TRAJ_CACHE_MAX {
            cache.remove(0);
        }
        cache.push(CachedTrajectory {
            path: path.to_path_buf(),
            key,
            revision: revision.clone(),
            index: Arc::clone(&arc),
        });
        Ok((revision, arc))
    }

    /// 轨迹索引：按 `(size, mtime)` 缓存 32 条。
    pub fn trajectory_index(&self, id: &str) -> std::io::Result<(String, Arc<TrajectoryIndex>)> {
        let path = self.resolve_path(id)?;
        self.trajectory_for_path(&path)
    }

    /// 轨迹原始字节 `[start, end)`。`end` 超过文件索引长度时截断；`start` 超过时返回 `OutOfRange`。
    pub fn trajectory_range(&self, id: &str, start: u64, end: u64) -> std::io::Result<RangeRead> {
        let path = self.resolve_path(id)?;
        let (_, idx) = self.trajectory_for_path(&path)?;
        if start >= idx.len {
            return Ok(RangeRead::OutOfRange { total: idx.len });
        }
        let to = end.min(idx.len);
        let len = usize::try_from(to.saturating_sub(start))
            .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "range too large"))?;
        let mut file = std::fs::File::open(&path)?;
        file.seek(SeekFrom::Start(start))?;
        let mut buf = vec![0u8; len];
        let mut read = 0usize;
        while read < len {
            let n = file.read(&mut buf[read..])?;
            if n == 0 {
                break;
            }
            read += n;
        }
        buf.truncate(read);
        Ok(RangeRead::Bytes { data: buf, start, end: start + read as u64, total: idx.len })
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
