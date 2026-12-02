//! 多 Agent 会话目录的内存索引与两级读取。
//!
//! 索引保存在进程内存，不落盘，2 秒内复用：
//! - `pi`：`review_catalog::scan_root` 读头 256KB 与尾 64KB，命中当天的文件再 mmap 精读。
//! - `agy`：`agy::scan_agy` 只读查询 `conversation_summaries.db` 与 `transcript.jsonl` 头 4KB 缓存，命中当天的文件再 mmap 精读。

use std::collections::{HashMap, HashSet};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use review_catalog::{scan_root, SessionEntry};
use review_core::{
    extract, extract_agy, index as index_pi_trajectory, index_agy as index_agy_trajectory,
    pi_to_canonical, AgyMeta, CanonicalExtract, Fingerprint, TrajectoryIndex,
};

use crate::agy::{scan_agy, AgyEntry, HeadCache};

/// `pi` 索引条目。
#[derive(Clone, Debug)]
pub struct Entry {
    pub id: String,
    pub path: PathBuf,
    pub fingerprint: Fingerprint,
    /// 会话头 `timestamp`，毫秒。
    pub created: i64,
    /// 尾窗口内最后一条带时间戳的消息行，毫秒。
    pub modified: i64,
    pub first_message: String,
    pub cwd: String,
    pub project_key: String,
    pub name: Option<String>,
}

/// 跨源候选会话引用。
#[derive(Clone, Debug)]
pub enum Candidate {
    Pi { path: PathBuf, title: Option<String> },
    Agy { path: PathBuf, meta: AgyMeta },
}

impl Candidate {
    pub fn path(&self) -> &Path {
        match self {
            Candidate::Pi { path, .. } | Candidate::Agy { path, .. } => path,
        }
    }
}

#[derive(Default)]
struct Index {
    by_path: HashMap<PathBuf, Entry>,
    agy_by_id: HashMap<String, AgyEntry>,
    agy_head_cache: HeadCache,
    refreshed_at: Option<Instant>,
}

const TRAJ_CACHE_MAX: usize = 32;

struct CachedTrajectory {
    path: PathBuf,
    key: String,
    agent: String,
    revision: String,
    index: Arc<TrajectoryIndex>,
}

pub enum RangeRead {
    Bytes { data: Vec<u8>, start: u64, end: u64, total: u64 },
    OutOfRange { total: u64 },
}

pub struct Catalog {
    root: PathBuf,
    agy_home: Option<PathBuf>,
    index: Mutex<Index>,
    traj_cache: Mutex<Vec<CachedTrajectory>>,
}

impl Catalog {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self::with_agy(root, None)
    }

    pub fn with_agy(root: impl Into<PathBuf>, agy_home: Option<PathBuf>) -> Self {
        Catalog {
            root: root.into(),
            agy_home,
            index: Mutex::new(Index::default()),
            traj_cache: Mutex::new(Vec::new()),
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn agy_home(&self) -> Option<&Path> {
        self.agy_home.as_deref()
    }

    /// 刷新索引：`pi` 扫 `root`（若存在），`agy` 扫 `agy_home`（若配置）。2 秒内重复调用直接返回。
    pub fn refresh(&self) -> std::io::Result<usize> {
        let mut index = self.index.lock().unwrap();
        if let Some(at) = index.refreshed_at {
            if at.elapsed() < Duration::from_secs(2) {
                return Ok(index.by_path.len() + index.agy_by_id.len());
            }
        }

        if self.root.exists() {
            let entries: Vec<SessionEntry> = scan_root(&self.root)?;
            let mut seen: HashSet<PathBuf> = HashSet::with_capacity(entries.len());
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
                    name: e.name,
                };
                next.insert(path, entry);
            }
            index.by_path = next;
        } else {
            index.by_path.clear();
        }

        if let Some(agy_home) = &self.agy_home {
            let mut cache = std::mem::take(&mut index.agy_head_cache);
            let agy_entries = scan_agy(agy_home, &mut cache);
            index.agy_head_cache = cache;
            let mut next_agy = HashMap::with_capacity(agy_entries.len());
            for entry in agy_entries {
                next_agy.insert(entry.meta.id.clone(), entry);
            }
            index.agy_by_id = next_agy;
        }

        index.refreshed_at = Some(Instant::now());
        Ok(index.by_path.len() + index.agy_by_id.len())
    }

    /// 返回首尾时间与 `[day_start, day_end)` 有重叠的候选会话。
    pub fn candidates_for_day(&self, day: &str, day_start: i64, day_end: i64) -> std::io::Result<Vec<Candidate>> {
        self.refresh()?;
        let index = self.index.lock().unwrap();
        let mut out = Vec::new();
        for e in index.by_path.values() {
            if e.created < day_end
                && e.modified >= day_start
                && created_date_of(&e.path).is_none_or(|d| d.as_str() <= day)
            {
                out.push(Candidate::Pi { path: e.path.clone(), title: e.name.clone() });
            }
        }
        for e in index.agy_by_id.values() {
            if e.created < day_end && e.modified >= day_start {
                out.push(Candidate::Agy { path: e.path.clone(), meta: e.meta.clone() });
            }
        }
        Ok(out)
    }

    /// 有会话活动的日期集合（本地时区）。按日分桶，跨日的会话每天各记一次。
    pub fn days(&self, tz: chrono_tz::Tz) -> std::io::Result<Vec<(String, usize)>> {
        self.refresh()?;
        let index = self.index.lock().unwrap();
        let mut counts: HashMap<String, usize> = HashMap::new();
        let mut count_range = |created: i64, modified: i64| {
            if created <= 0 {
                return;
            }
            let Some(c_dt) = chrono::DateTime::from_timestamp_millis(created) else { return };
            let Some(m_dt) = chrono::DateTime::from_timestamp_millis(modified.max(created)) else { return };
            let mut d = c_dt.with_timezone(&tz).date_naive();
            let end = m_dt.with_timezone(&tz).date_naive();
            // 防止异常跨度导致死循环/内存爆炸
            if (end - d).num_days() > 365 {
                d = end;
            }
            while d <= end {
                *counts.entry(d.to_string()).or_default() += 1;
                d += chrono::Duration::days(1);
            }
        };

        for e in index.by_path.values() {
            count_range(e.created, e.modified);
        }
        for e in index.agy_by_id.values() {
            count_range(e.created, e.modified);
        }

        let mut days: Vec<(String, usize)> = counts.into_iter().collect();
        days.sort();
        Ok(days)
    }

    /// 按 id 找候选会话（跨 `pi` 与 `agy`）。
    pub fn find_by_id(&self, id: &str) -> Option<Candidate> {
        let guard = self.index.lock().unwrap();
        if let Some(hit) = guard.by_path.values().find(|e| e.id == id) {
            return Some(Candidate::Pi { path: hit.path.clone(), title: hit.name.clone() });
        }
        if let Some(hit) = guard.agy_by_id.get(id) {
            return Some(Candidate::Agy { path: hit.path.clone(), meta: hit.meta.clone() });
        }
        guard
            .by_path
            .values()
            .find(|e| e.path.file_name().and_then(|n| n.to_str()).map(|n| n.contains(id)).unwrap_or(false))
            .map(|e| Candidate::Pi { path: e.path.clone(), title: e.name.clone() })
    }

    fn resolve_candidate(&self, id: &str) -> std::io::Result<Candidate> {
        if let Some(c) = self.find_by_id(id) {
            return Ok(c);
        }
        let _ = self.refresh()?;
        self.find_by_id(id)
            .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::NotFound, "session_not_found"))
    }

    fn trajectory_for_candidate(&self, c: &Candidate) -> std::io::Result<(String, String, Arc<TrajectoryIndex>, PathBuf)> {
        let (path, agent) = match c {
            Candidate::Pi { path, .. } => (path.clone(), "pi".to_string()),
            Candidate::Agy { path, .. } => (path.clone(), "agy".to_string()),
        };
        let meta = std::fs::metadata(&path)?;
        let size = meta.len();
        let mtime_ns = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let key = format!("{agent}:{size}:{mtime_ns}");
        {
            let cache = self.traj_cache.lock().unwrap();
            if let Some(hit) = cache.iter().find(|c| c.path == path && c.key == key) {
                return Ok((hit.agent.clone(), hit.revision.clone(), Arc::clone(&hit.index), path));
            }
        }
        let file = std::fs::File::open(&path)?;
        let mapped = unsafe { memmap2::Mmap::map(&file)? };
        let idx = match agent.as_str() {
            "pi" => index_pi_trajectory(&mapped).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "不是 pi 会话文件")
            })?,
            _ => index_agy_trajectory(&mapped).ok_or_else(|| {
                std::io::Error::new(std::io::ErrorKind::InvalidData, "无效的 agy 轨迹文件")
            })?,
        };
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
            path: path.clone(),
            key,
            agent: agent.clone(),
            revision: revision.clone(),
            index: Arc::clone(&arc),
        });
        Ok((agent, revision, arc, path))
    }

    /// 轨迹索引：按 `(agent, size, mtime)` 缓存 32 条。
    pub fn trajectory_index(&self, id: &str) -> std::io::Result<(String, String, Arc<TrajectoryIndex>)> {
        let candidate = self.resolve_candidate(id)?;
        let (agent, revision, idx, _) = self.trajectory_for_candidate(&candidate)?;
        Ok((agent, revision, idx))
    }

    /// 轨迹原始字节 `[start, end)`。`end` 超过文件索引长度时截断；`start` 超过时返回 `OutOfRange`。
    pub fn trajectory_range(&self, id: &str, start: u64, end: u64) -> std::io::Result<RangeRead> {
        let candidate = self.resolve_candidate(id)?;
        let (_, _, idx, path) = self.trajectory_for_candidate(&candidate)?;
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

    /// 精读候选会话并投影为通用 `CanonicalExtract`。
    pub fn extract(&self, c: &Candidate) -> std::io::Result<CanonicalExtract> {
        match c {
            Candidate::Pi { path, title } => {
                let file = std::fs::File::open(path)?;
                let mapped = unsafe { memmap2::Mmap::map(&file)? };
                if !mapped.starts_with(b"{\"type\":\"session\"") {
                    return Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "not a pi session"));
                }
                Ok(pi_to_canonical(extract(&mapped), title.clone()))
            }
            Candidate::Agy { path, meta } => {
                let file = std::fs::File::open(path)?;
                let mapped = unsafe { memmap2::Mmap::map(&file)? };
                Ok(extract_agy(&mapped, meta))
            }
        }
    }
}

/// 文件名 `<UTC时间>_<uuid>.jsonl` 的日期部分。不是这个形状返回 None。
fn created_date_of(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let (date, _) = name.split_once('T')?;
    if date.len() == 10 && date.as_bytes()[4] == b'-' && date.as_bytes()[7] == b'-' {
        Some(date.to_string())
    } else {
        None
    }
}
