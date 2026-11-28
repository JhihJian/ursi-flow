//! 会话目录的内存索引与三级读取。
//!
//! 索引是 `HashMap<路径, 指纹>`，进程内存，不落盘。每次查询前刷新一次 stat，2 秒内的请求复用。
//! 三级读取：stat（全部文件）→ 首尾读（文件名日期不晚于查询日的文件）→ 精读（首尾时间命中当天的文件）。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use review_core::{extract, time_range, Fingerprint, SessionExtract, TimeRange};

/// 索引里的一条。
#[derive(Clone, Debug)]
pub struct Entry {
    pub path: PathBuf,
    pub fingerprint: Fingerprint,
    /// 文件名里的 UTC 日期 `YYYY-MM-DD`，会话创建日。只用于「晚于查询日一定不命中」的剪枝。
    pub created_date: Option<String>,
    /// 首尾读的结果，按需填充。
    pub range: Option<TimeRange>,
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

    /// 刷新索引：遍历根目录，新文件加入、消失的移除、指纹变化的清掉首尾读缓存。
    /// 2 秒内重复调用直接返回。
    pub fn refresh(&self) -> std::io::Result<usize> {
        let mut index = self.index.lock().unwrap();
        if let Some(at) = index.refreshed_at {
            if at.elapsed() < Duration::from_secs(2) {
                return Ok(index.by_path.len());
            }
        }
        let mut seen: HashSet<PathBuf> = HashSet::new();
        walk(&self.root, &mut |path, fingerprint, created_date| {
            seen.insert(path.to_path_buf());
            match index.by_path.get_mut(path) {
                Some(entry) if entry.fingerprint == fingerprint => {}
                Some(entry) => {
                    entry.fingerprint = fingerprint;
                    entry.range = None;
                }
                None => {
                    index.by_path.insert(path.to_path_buf(), Entry { path: path.to_path_buf(), fingerprint, created_date, range: None });
                }
            }
        });
        index.by_path.retain(|p, _| seen.contains(p));
        index.refreshed_at = Some(Instant::now());
        Ok(index.by_path.len())
    }

    /// 对 created_date 不晚于 `day` 的文件做首尾读，返回首尾时间与当日有重叠的文件。
    ///
    /// 区间是半开的：`first < day_end && last >= day_start`。
    pub fn candidates_for_day(&self, day: &str, day_start: i64, day_end: i64) -> std::io::Result<Vec<PathBuf>> {
        self.refresh()?;
        let index = self.index.lock().unwrap();
        let paths: Vec<PathBuf> = index
            .by_path
            .values()
            .filter(|e| e.created_date.as_deref().is_none_or(|d| d <= day))
            .map(|e| e.path.clone())
            .collect();
        drop(index);
        let mut hits = vec![];
        for path in paths {
            let range = {
                let index = self.index.lock().unwrap();
                index.by_path.get(&path).and_then(|e| e.range.clone())
            };
            let range = match range {
                Some(r) => r,
                None => {
                    let bytes = read_head_tail(&path)?;
                    // 只读首尾，不读整个文件：time_range 只要头 64KB 与尾 4KB
                    let r = time_range(&bytes);
                    let mut index = self.index.lock().unwrap();
                    if let Some(e) = index.by_path.get_mut(&path) {
                        e.range = Some(r.clone());
                    }
                    r
                }
            };
            let (Some(first), Some(last)) = (range.first_message_at, range.last_message_at) else { continue };
            if first < day_end && last >= day_start {
                hits.push(path);
            }
        }
        Ok(hits)
    }

    /// 有会话活动的日期集合（本地时区）。对全部文件做首尾读，按日分桶。
    pub fn days(&self, tz: chrono_tz::Tz) -> std::io::Result<Vec<(String, usize)>> {
        self.refresh()?;
        let paths: Vec<PathBuf> = { self.index.lock().unwrap().by_path.values().map(|e| e.path.clone()).collect() };
        let mut counts: HashMap<String, usize> = HashMap::new();
        for path in paths {
            let range = self.range_of(&path)?;
            let (Some(first), Some(last)) = (range.first_message_at, range.last_message_at) else { continue };
            let mut d = chrono::DateTime::from_timestamp(first / 1000, 0).unwrap().with_timezone(&tz).date_naive();
            let end = chrono::DateTime::from_timestamp(last / 1000, 0).unwrap().with_timezone(&tz).date_naive();
            while d <= end {
                *counts.entry(d.to_string()).or_default() += 1;
                d += chrono::Duration::days(1);
            }
        }
        let mut days: Vec<(String, usize)> = counts.into_iter().collect();
        days.sort();
        Ok(days)
    }

    fn range_of(&self, path: &Path) -> std::io::Result<TimeRange> {
        if let Some(r) = self.index.lock().unwrap().by_path.get(path).and_then(|e| e.range.clone()) {
            return Ok(r);
        }
        let bytes = read_head_tail(path)?;
        let r = time_range(&bytes);
        if let Some(e) = self.index.lock().unwrap().by_path.get_mut(path) {
            e.range = Some(r.clone());
        }
        Ok(r)
    }

    /// 按 id 找文件。id 是文件名 `<时间>_<id>.jsonl` 的一部分，也是首行 `id`。
    pub fn find_by_id(&self, id: &str) -> Option<PathBuf> {
        let index = self.index.lock().unwrap();
        index.by_path.values().find(|e| e.path.file_name().and_then(|n| n.to_str()).map(|n| n.contains(id)).unwrap_or(false)).map(|e| e.path.clone())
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

/// 只读文件头 64KB 与尾 4KB，拼成一个让 `time_range` 工作的小 buffer。
///
/// 拼接处可能切断一行，但 `time_range` 只看头的第一行 message 与尾的最后一个完整行，
/// 中间是什么它不管。
fn read_head_tail(path: &Path) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let meta = std::fs::metadata(path)?;
    let size = meta.len();
    if size <= 64 * 1024 + 4 * 1024 {
        return std::fs::read(path);
    }
    let mut f = std::fs::File::open(path)?;
    let mut out = Vec::with_capacity(64 * 1024 + 4 * 1024 + 1);
    let mut head = vec![0u8; 64 * 1024];
    f.read_exact(&mut head)?;
    out.extend_from_slice(&head);
    out.push(b'\n');
    use std::io::Seek;
    f.seek(std::io::SeekFrom::Start(size - 4 * 1024))?;
    let mut tail = vec![0u8; 4 * 1024];
    f.read_exact(&mut tail)?;
    out.extend_from_slice(&tail);
    Ok(out)
}

fn walk(root: &Path, visit: &mut dyn FnMut(&Path, Fingerprint, Option<String>)) {
    let Ok(rd) = std::fs::read_dir(root) else { return };
    for entry in rd.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if path.file_name().map(|n| n != "subagents").unwrap_or(true) {
                walk(&path, visit);
            }
            continue;
        }
        if path.extension().map(|x| x != "jsonl").unwrap_or(true) {
            continue;
        }
        // 只认 pi 格式：首行是 {"type":"session"}。其它格式（Claude Code 风格）不在范围。
        let Ok(mut f) = std::fs::File::open(&path) else { continue };
        let mut head = [0u8; 20];
        use std::io::Read;
        if f.read_exact(&mut head).is_err() || !head.starts_with(b"{\"type\":\"session\"") {
            continue;
        }
        let Ok(fingerprint) = Fingerprint::of(&path) else { continue };
        let created_date = created_date_of(&path);
        visit(&path, fingerprint, created_date);
    }
}

/// 文件名 `<UTC时间>_<uuid>.jsonl` 的日期部分。
fn created_date_of(path: &Path) -> Option<String> {
    let name = path.file_name()?.to_str()?;
    let (date, _) = name.split_once('T')?;
    if date.len() == 10 && date.as_bytes()[4] == b'-' && date.as_bytes()[7] == b'-' {
        Some(date.to_string())
    } else {
        None
    }
}
