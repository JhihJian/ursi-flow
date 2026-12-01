use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::OnceLock;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use notify::{EventKind, RecursiveMode, Watcher};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use tokio::io::AsyncReadExt;
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, Semaphore};
use tokio::time::timeout;

use crate::error::{ResourceError, Result};
use crate::path_guard::{
    assert_valid_segment, assert_valid_segments, expand_tilde, map_io_error, path_to_utf8,
    resolve_inside_root,
};
use crate::protocol::{Request, Response};
use crate::types::{
    BrowseOutput, DownloadOutput, EntryDto, EntryType, ExecOutput, GitBranchNodeDto,
    GitBranchNodeKind, GitBranchesDto, GitChangeDto, GitChangeKind, GitDiffDto, GitStatusDto,
    PresenceLockEntry, ReadOutput, SqlValue, SqliteQueryOutput, StreamEvent, StreamInput,
    WatchEventDto, WatchEventKind, WriteOptions, WriteOutput,
};

const TEXT_LIMIT_BYTES: u64 = 2 * 1024 * 1024;
const DOWNLOAD_LIMIT_BYTES: u64 = 30 * 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(60);
const DEFAULT_EXEC_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_EXEC_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXEC: usize = 16;

fn exec_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(MAX_CONCURRENT_EXEC))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecMetricsSnapshot {
    pub started: u64,
    pub succeeded: u64,
    pub timed_out: u64,
    pub rejected_backpressure: u64,
    pub active: usize,
}

struct ExecMetrics {
    started: AtomicU64,
    succeeded: AtomicU64,
    timed_out: AtomicU64,
    rejected_backpressure: AtomicU64,
    active: AtomicUsize,
}

fn exec_metrics() -> &'static ExecMetrics {
    static METRICS: OnceLock<ExecMetrics> = OnceLock::new();
    METRICS.get_or_init(|| ExecMetrics {
        started: AtomicU64::new(0),
        succeeded: AtomicU64::new(0),
        timed_out: AtomicU64::new(0),
        rejected_backpressure: AtomicU64::new(0),
        active: AtomicUsize::new(0),
    })
}

pub fn exec_metrics_snapshot() -> ExecMetricsSnapshot {
    let m = exec_metrics();
    ExecMetricsSnapshot {
        started: m.started.load(Ordering::Relaxed),
        succeeded: m.succeeded.load(Ordering::Relaxed),
        timed_out: m.timed_out.load(Ordering::Relaxed),
        rejected_backpressure: m.rejected_backpressure.load(Ordering::Relaxed),
        active: m.active.load(Ordering::Relaxed),
    }
}

struct ActiveExecGuard;

impl ActiveExecGuard {
    fn enter() -> Self {
        let m = exec_metrics();
        m.started.fetch_add(1, Ordering::Relaxed);
        m.active.fetch_add(1, Ordering::Relaxed);
        Self
    }
}

impl Drop for ActiveExecGuard {
    fn drop(&mut self) {
        exec_metrics().active.fetch_sub(1, Ordering::Relaxed);
    }
}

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

pub fn realize_sync(raw_root: &str) -> Result<String> {
    let expanded = expand_tilde(raw_root.trim());
    let real = fs::canonicalize(&expanded).map_err(|e| map_io_error(&e, &[]))?;
    let meta = fs::metadata(&real).map_err(|e| map_io_error(&e, &[]))?;
    if !meta.is_dir() {
        return Err(ResourceError::bad_request(format!(
            "不是目录：{}",
            path_to_utf8(&real)
        )));
    }
    Ok(path_to_utf8(&real))
}

pub fn browse_sync(raw_root: &str) -> Result<BrowseOutput> {
    let real_str = realize_sync(raw_root)?;
    let real = Path::new(&real_str);
    let parent_path = real.parent().map(path_to_utf8);
    let read_dir = fs::read_dir(real).map_err(|e| map_io_error(&e, &[]))?;
    let mut names = Vec::new();
    for item in read_dir.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if fs::metadata(item.path()).map(|m| m.is_dir()).unwrap_or(false) {
            names.push(name);
        }
    }
    names.sort();
    Ok(BrowseOutput {
        real_path: real_str,
        parent_path,
        entries: names,
    })
}

pub fn create_dir_sync(raw_root: &str, name: &str) -> Result<String> {
    assert_valid_segment(name)?;
    let real_str = realize_sync(raw_root)?;
    let target = Path::new(&real_str).join(name);
    fs::create_dir(&target).map_err(|e| map_io_error(&e, &[name.to_string()]))?;
    let created_real =
        fs::canonicalize(&target).map_err(|e| map_io_error(&e, &[name.to_string()]))?;
    Ok(path_to_utf8(&created_real))
}

pub fn list_sync(root: &str, segments: &[String]) -> Result<Vec<EntryDto>> {
    let (_, abs) = resolve_inside_root(root, segments)?;
    let read_dir = fs::read_dir(&abs).map_err(|e| map_io_error(&e, segments))?;
    let mut entries = Vec::new();
    for item in read_dir {
        let item = match item {
            Ok(i) => i,
            Err(_) => continue,
        };
        let name = item.file_name().to_string_lossy().into_owned();
        let entry = match fs::metadata(item.path()) {
            Ok(meta) => entry_from_meta(name, &meta),
            Err(_) => {
                let is_dir = item.file_type().map(|t| t.is_dir()).unwrap_or(false);
                EntryDto {
                    name,
                    entry_type: if is_dir { EntryType::Dir } else { EntryType::File },
                    size: 0,
                    mtime: 0.0,
                }
            }
        };
        entries.push(entry);
    }
    entries.sort_by(|a, b| match (a.entry_type, b.entry_type) {
        (EntryType::Dir, EntryType::File) => std::cmp::Ordering::Less,
        (EntryType::File, EntryType::Dir) => std::cmp::Ordering::Greater,
        _ => a.name.cmp(&b.name),
    });
    Ok(entries)
}

pub fn read_sync(root: &str, segments: &[String]) -> Result<ReadOutput> {
    assert_valid_segments(segments)?;
    if segments.is_empty() {
        return Err(ResourceError::bad_request("read 需要文件路径"));
    }
    let (_, abs) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    if !meta.is_file() {
        return Err(ResourceError::bad_request("read 只支持普通文件"));
    }
    if meta.len() > TEXT_LIMIT_BYTES {
        return Err(ResourceError::too_large(format!(
            "文件超过 2MB 编辑上限（{} 字节）",
            meta.len()
        )));
    }
    let bytes = fs::read(&abs).map_err(|e| map_io_error(&e, segments))?;
    if memchr::memchr(0, &bytes).is_some() {
        return Err(ResourceError::binary(
            "文件含 NUL 字节，按二进制处理，不进编辑器",
        ));
    }
    let content = String::from_utf8_lossy(&bytes).into_owned();
    Ok(ReadOutput {
        content,
        mtime: mtime_ms(&meta),
        size: meta.len(),
    })
}

pub async fn download_local(root: &str, segments: &[String]) -> Result<DownloadOutput> {
    assert_valid_segments(segments)?;
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    let base_name = segments
        .last()
        .cloned()
        .or_else(|| {
            real_root
                .file_name()
                .map(|n| n.to_string_lossy().into_owned())
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "workspace".to_string());

    if meta.is_file() {
        if meta.len() > DOWNLOAD_LIMIT_BYTES {
            return Err(ResourceError::too_large(format!(
                "文件超过 30MB 下载上限（{} 字节）",
                meta.len()
            )));
        }
        let abs_clone = abs.clone();
        let segs_clone = segments.to_vec();
        let data = tokio::task::spawn_blocking(move || {
            fs::read(&abs_clone).map_err(|e| map_io_error(&e, &segs_clone))
        })
        .await
        .map_err(|e| ResourceError::io(500, e.to_string()))??;
        return Ok(DownloadOutput {
            filename: base_name,
            mime: "application/octet-stream".to_string(),
            data,
        });
    }

    if !meta.is_dir() {
        return Err(ResourceError::bad_request("只支持下载文件或目录"));
    }

    let parent = abs.parent().unwrap_or(&abs);
    let target_name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| ".".to_string());

    let mut cmd = Command::new("tar");
    cmd.args(["-czf", "-", "--", &target_name])
        .current_dir(parent)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let child = cmd
        .spawn()
        .map_err(|e| ResourceError::io(500, format!("启动 tar 打包失败：{e}")))?;

    let output = match timeout(Duration::from_secs(60), child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| ResourceError::io(500, format!("tar 打包失败：{e}")))?,
        Err(_) => return Err(ResourceError::io(500, "目录打包超时")),
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(ResourceError::io(
            500,
            format!("目录打包失败：{}", stderr.trim()),
        ));
    }

    if output.stdout.len() as u64 > DOWNLOAD_LIMIT_BYTES {
        return Err(ResourceError::too_large(format!(
            "目录归档超过 30MB 下载上限（{} 字节）",
            output.stdout.len()
        )));
    }

    Ok(DownloadOutput {
        filename: format!("{base_name}.tar.gz"),
        mime: "application/gzip".to_string(),
        data: output.stdout,
    })
}

pub fn write_sync(
    root: &str,
    segments: &[String],
    content: &[u8],
    options: &WriteOptions,
) -> Result<WriteOutput> {
    assert_valid_segments(segments)?;
    if segments.is_empty() {
        return Err(ResourceError::bad_request("write 需要文件路径"));
    }
    let (_, abs) = resolve_inside_root(root, segments)?;
    let current_mtime = match fs::metadata(&abs) {
        Ok(meta) => Some(mtime_ms(&meta)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(map_io_error(&e, segments)),
    };

    if !options.overwrite {
        match (current_mtime, options.expect_mtime) {
            (Some(_), None) => {
                return Err(ResourceError::conflict(
                    "文件已被外部创建，刷新后再保存",
                ));
            }
            (Some(cur), Some(exp)) if (cur - exp).abs() > 0.5 => {
                return Err(ResourceError::conflict(
                    "文件已被外部修改（mtime 不一致）",
                ));
            }
            (None, Some(_)) => {
                return Err(ResourceError::conflict(
                    "文件已被外部删除，刷新后再保存",
                ));
            }
            _ => {}
        }
    }

    let parent = abs
        .parent()
        .ok_or_else(|| ResourceError::bad_request("无效目标目录"))?;
    let base = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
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
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    Ok(WriteOutput {
        mtime: mtime_ms(&meta),
    })
}

pub fn stat_sync(root: &str, segments: &[String]) -> Result<EntryDto> {
    let (_, abs) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(entry_from_meta(name, &meta))
}

pub fn mkdir_sync(root: &str, segments: &[String]) -> Result<EntryDto> {
    assert_valid_segments(segments)?;
    if segments.is_empty() {
        return Err(ResourceError::bad_request("mkdir 需要目录名"));
    }
    let (_, abs) = resolve_inside_root(root, segments)?;
    fs::create_dir(&abs).map_err(|e| map_io_error(&e, segments))?;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    let name = segments.last().cloned().unwrap_or_default();
    Ok(entry_from_meta(name, &meta))
}

pub fn rename_sync(root: &str, segments: &[String], new_name: &str) -> Result<EntryDto> {
    assert_valid_segments(segments)?;
    if segments.is_empty() {
        return Err(ResourceError::bad_request("rename 需要条目路径"));
    }
    assert_valid_segment(new_name)?;
    let (_, abs) = resolve_inside_root(root, segments)?;
    let mut target_segs = segments[..segments.len() - 1].to_vec();
    target_segs.push(new_name.to_string());
    let (_, target) = resolve_inside_root(root, &target_segs)?;
    fs::rename(&abs, &target).map_err(|e| map_io_error(&e, segments))?;
    let meta = fs::metadata(&target).map_err(|e| map_io_error(&e, &target_segs))?;
    Ok(entry_from_meta(new_name.to_string(), &meta))
}

pub fn delete_sync(root: &str, segments: &[String]) -> Result<()> {
    assert_valid_segments(segments)?;
    if segments.is_empty() {
        return Err(ResourceError::bad_request("不能删除 workspace 根目录"));
    }
    let (_, abs) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    if meta.is_dir() {
        fs::remove_dir_all(&abs).map_err(|e| map_io_error(&e, segments))?;
    } else {
        fs::remove_file(&abs).map_err(|e| map_io_error(&e, segments))?;
    }
    Ok(())
}

// ---------------- Git ----------------

async fn run_git(cwd: &Path, args: &[&str], timeout_dur: Duration, no_locks: bool) -> Result<String> {
    let mut cmd = Command::new("git");
    if no_locks {
        cmd.arg("--no-optional-locks");
    }
    cmd.arg("-c").arg("core.quotepath=false").args(args);
    cmd.current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0");
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }

    let child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            ResourceError::git_unavailable("git 命令不存在")
        } else {
            ResourceError::git_unavailable(e.to_string())
        }
    })?;

    let output = match timeout(timeout_dur, child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| ResourceError::git_unavailable(e.to_string()))?,
        Err(_) => return Err(ResourceError::git_unavailable("git 执行超时")),
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let first_line = stderr
            .lines()
            .find(|l| !l.trim().is_empty())
            .unwrap_or("git 执行失败");
        return Err(ResourceError::git_unavailable(first_line.to_string()));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn split_records(output: &str) -> Result<(Vec<String>, Option<String>)> {
    let mut parts: Vec<String> = output.split('\0').map(|s| s.to_string()).collect();
    let branch_line = if parts.first().is_some_and(|p| p.starts_with("## ")) {
        Some(parts.remove(0))
    } else {
        None
    };
    if parts.last().is_some_and(|p| p.is_empty()) {
        parts.pop();
    }
    for field in &parts {
        if field.contains('\n') {
            return Err(ResourceError::git_unavailable(
                "porcelain 输出含换行分隔，git 版本过旧",
            ));
        }
    }
    Ok((parts, branch_line))
}

fn parse_branch_line(line: Option<&str>) -> (Option<String>, Option<String>, u32, u32) {
    let Some(line) = line else {
        return (None, None, 0, 0);
    };
    let body = line.strip_prefix("## ").unwrap_or(line);
    if body == "HEAD (no branch)" {
        return (None, None, 0, 0);
    }
    if let Some(branch) = body.strip_prefix("No commits yet on ") {
        return (Some(branch.to_string()), None, 0, 0);
    }
    if let Some(dots) = body.find("...") {
        let branch = &body[..dots];
        let rest = &body[dots + 3..];
        let (upstream, bracket) = match rest.find(" [") {
            Some(idx) => (&rest[..idx], Some(&rest[idx + 2..rest.len().saturating_sub(1)])),
            None => (rest, None),
        };
        let mut ahead = 0u32;
        let mut behind = 0u32;
        if let Some(counts) = bracket {
            for part in counts.split(',') {
                let p = part.trim();
                if let Some(n) = p.strip_prefix("ahead ") {
                    ahead = n.parse().unwrap_or(0);
                } else if let Some(n) = p.strip_prefix("behind ") {
                    behind = n.parse().unwrap_or(0);
                }
            }
        }
        return (
            Some(branch.to_string()),
            Some(upstream.to_string()),
            ahead,
            behind,
        );
    }
    let plain = body.split_whitespace().next().map(|s| s.to_string());
    (plain, None, 0, 0)
}

fn sanitize_git_segments(segs: Vec<String>) -> Result<Vec<String>> {
    for seg in &segs {
        if seg.is_empty()
            || seg == "."
            || seg == ".."
            || seg.contains('/')
            || seg.contains('\\')
            || seg.contains('\0')
        {
            return Err(ResourceError::git_unavailable(format!(
                "git 返回了非法路径段：{seg:?}"
            )));
        }
    }
    Ok(segs)
}

fn parse_changes(fields: &[String]) -> Result<Vec<GitChangeDto>> {
    let mut changes = Vec::new();
    let mut i = 0;
    while i < fields.len() {
        let field = &fields[i];
        let chars: Vec<char> = field.chars().collect();
        if chars.len() < 4 || chars[2] != ' ' {
            i += 1;
            continue;
        }
        let index = chars[0];
        let worktree = chars[1];
        let repo_path: String = chars[3..].iter().collect();
        if index == 'R' || index == 'C' {
            i += 1; // skip old path record
        }
        let is_dir = index == '?' && worktree == '?' && repo_path.ends_with('/');
        let normalized = if is_dir {
            &repo_path[..repo_path.len() - 1]
        } else {
            repo_path.as_str()
        };
        let segments = sanitize_git_segments(
            normalized.split('/').map(|s| s.to_string()).collect(),
        )?;
        changes.push(GitChangeDto {
            path: segments,
            index: index.to_string(),
            worktree: worktree.to_string(),
            kind: if is_dir {
                GitChangeKind::Dir
            } else {
                GitChangeKind::File
            },
        });
        i += 1;
    }
    Ok(changes)
}

fn parse_numstat_totals(numstat: &str) -> (u32, u32) {
    let mut additions = 0u32;
    let mut deletions = 0u32;
    for line in numstat.lines() {
        let mut parts = line.split('\t');
        let Some(add_s) = parts.next() else { continue };
        let Some(del_s) = parts.next() else { continue };
        if parts.next().is_none() {
            continue;
        }
        if let Ok(n) = add_s.parse::<u32>() {
            additions = additions.saturating_add(n);
        }
        if let Ok(n) = del_s.parse::<u32>() {
            deletions = deletions.saturating_add(n);
        }
    }
    (additions, deletions)
}

fn map_changes_to_workspace(
    real_root: &Path,
    repo_root: &Path,
    changes: Vec<GitChangeDto>,
) -> Result<Vec<GitChangeDto>> {
    let mut mapped = Vec::new();
    for change in changes {
        let mut abs = repo_root.to_path_buf();
        for seg in &change.path {
            abs.push(seg);
        }
        let Ok(rel) = abs.strip_prefix(real_root) else {
            continue;
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let segs: Vec<String> = rel
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        mapped.push(GitChangeDto {
            path: sanitize_git_segments(segs)?,
            index: change.index,
            worktree: change.worktree,
            kind: change.kind,
        });
    }
    Ok(mapped)
}

fn is_not_repo_error(err: &ResourceError) -> bool {
    let lower = err.message.to_lowercase();
    lower.contains("not a git repository") || lower.contains("fatal")
}

pub async fn git_status_local(root: &str) -> Result<GitStatusDto> {
    let real_str = realize_sync(root)?;
    let real_root = PathBuf::from(&real_str);

    let (status_out, toplevel_raw) = match tokio::try_join!(
        run_git(
            &real_root,
            &["status", "--porcelain=v1", "-z", "--branch"],
            GIT_TIMEOUT,
            true
        ),
        run_git(
            &real_root,
            &["rev-parse", "--show-toplevel"],
            GIT_TIMEOUT,
            true
        ),
    ) {
        Ok(res) => res,
        Err(e) if is_not_repo_error(&e) => {
            return Ok(GitStatusDto {
                is_repo: false,
                root: None,
                branch: None,
                upstream: None,
                ahead: 0,
                behind: 0,
                latest_commit_title: None,
                changes: Vec::new(),
                additions: 0,
                deletions: 0,
            });
        }
        Err(e) => return Err(e),
    };

    let toplevel = toplevel_raw.trim().to_string();
    let toplevel_path = PathBuf::from(&toplevel);
    let pathspec = if real_root == toplevel_path {
        "."
    } else {
        real_str.as_str()
    };
    let numstat_args = ["diff", "HEAD", "--numstat", "--", pathspec];
    let (numstat_res, commit_title_res) = tokio::join!(
        run_git(&real_root, &numstat_args, GIT_TIMEOUT, true),
        run_git(&real_root, &["log", "-1", "--format=%s"], GIT_TIMEOUT, true),
    );
    let numstat = numstat_res.unwrap_or_default();
    let latest_commit_title = commit_title_res
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let (fields, branch_line) = split_records(&status_out)?;
    let (branch, upstream, ahead, behind) = parse_branch_line(branch_line.as_deref());
    let raw_changes = parse_changes(&fields)?;
    let changes = map_changes_to_workspace(&real_root, &toplevel_path, raw_changes)?;
    let (additions, deletions) = parse_numstat_totals(&numstat);

    Ok(GitStatusDto {
        is_repo: true,
        root: Some(toplevel),
        branch,
        upstream,
        ahead,
        behind,
        latest_commit_title,
        changes,
        additions,
        deletions,
    })
}

struct BranchRef {
    short_name: String,
    hash: String,
    upstream: String,
    current: bool,
}

fn build_branch_tree(refs: &[BranchRef]) -> Vec<GitBranchNodeDto> {
    #[derive(Default)]
    struct DirBucket {
        dirs: BTreeMap<String, DirBucket>,
        leaves: Vec<GitBranchNodeDto>,
    }

    fn insert(bucket: &mut DirBucket, parts: &[&str], r: &BranchRef) {
        if parts.len() == 1 {
            bucket.leaves.push(GitBranchNodeDto {
                name: parts[0].to_string(),
                kind: GitBranchNodeKind::Branch,
                hash: Some(r.hash.clone()),
                current: Some(r.current),
                upstream: if r.upstream.is_empty() {
                    None
                } else {
                    Some(r.upstream.clone())
                },
                children: None,
            });
            return;
        }
        let child = bucket.dirs.entry(parts[0].to_string()).or_default();
        insert(child, &parts[1..], r);
    }

    fn into_nodes(bucket: DirBucket) -> Vec<GitBranchNodeDto> {
        let mut out: Vec<GitBranchNodeDto> = bucket
            .dirs
            .into_iter()
            .map(|(name, sub)| GitBranchNodeDto {
                name,
                kind: GitBranchNodeKind::Dir,
                hash: None,
                current: None,
                upstream: None,
                children: Some(into_nodes(sub)),
            })
            .collect();
        let mut leaves = bucket.leaves;
        leaves.sort_by(|a, b| a.name.cmp(&b.name));
        out.extend(leaves);
        out
    }

    let mut root = DirBucket::default();
    for r in refs {
        let parts: Vec<&str> = r.short_name.split('/').collect();
        if !parts.is_empty() {
            insert(&mut root, &parts, r);
        }
    }
    into_nodes(root)
}

pub async fn git_branches_local(root: &str) -> Result<GitBranchesDto> {
    let real_str = realize_sync(root)?;
    let real_root = PathBuf::from(&real_str);

    let (status_out, refs_out) = match tokio::try_join!(
        run_git(
            &real_root,
            &["status", "--porcelain=v1", "-z", "--branch"],
            GIT_TIMEOUT,
            true
        ),
        run_git(
            &real_root,
            &[
                "for-each-ref",
                "--format=%(refname)|%(objectname:short)|%(upstream:short)|%(HEAD)",
                "refs/heads",
                "refs/remotes"
            ],
            GIT_TIMEOUT,
            true
        ),
    ) {
        Ok(res) => res,
        Err(e) if is_not_repo_error(&e) => {
            return Ok(GitBranchesDto {
                is_repo: false,
                branch: None,
                locals: Vec::new(),
                remotes: Vec::new(),
            });
        }
        Err(e) => return Err(e),
    };

    let (_, branch_line) = split_records(&status_out)?;
    let (branch, _, _, _) = parse_branch_line(branch_line.as_deref());

    let mut locals = Vec::new();
    let mut remotes = Vec::new();
    for line in refs_out.lines() {
        if line.is_empty() {
            continue;
        }
        let mut parts = line.splitn(4, '|');
        let refname = parts.next().unwrap_or("");
        let hash = parts.next().unwrap_or("").to_string();
        let upstream = parts.next().unwrap_or("").to_string();
        let head_flag = parts.next().unwrap_or("").trim() == "*";
        if let Some(short) = refname.strip_prefix("refs/heads/") {
            locals.push(BranchRef {
                short_name: short.to_string(),
                hash,
                upstream,
                current: head_flag,
            });
        } else if let Some(short) = refname.strip_prefix("refs/remotes/") {
            if short == "HEAD" || short.ends_with("/HEAD") {
                continue;
            }
            remotes.push(BranchRef {
                short_name: short.to_string(),
                hash,
                upstream,
                current: head_flag,
            });
        }
    }

    Ok(GitBranchesDto {
        is_repo: true,
        branch,
        locals: build_branch_tree(&locals),
        remotes: build_branch_tree(&remotes),
    })
}

async fn ensure_tracked_branch(real_root: &Path) -> Result<()> {
    let status_out = run_git(
        real_root,
        &["status", "--porcelain=v1", "-z", "--branch"],
        GIT_TIMEOUT,
        true,
    )
    .await?;
    let (_, branch_line) = split_records(&status_out)?;
    let (branch, upstream, _, _) = parse_branch_line(branch_line.as_deref());
    if branch.is_none() {
        return Err(ResourceError::git_unavailable("detached HEAD 无法同步"));
    }
    if upstream.is_none() {
        return Err(ResourceError::git_unavailable("当前分支没有上游，无法同步"));
    }
    Ok(())
}

pub async fn git_push_local(root: &str) -> Result<()> {
    let real_str = realize_sync(root)?;
    let real_root = PathBuf::from(&real_str);
    ensure_tracked_branch(&real_root).await?;
    run_git(&real_root, &["push"], GIT_SYNC_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_pull_local(root: &str) -> Result<()> {
    let real_str = realize_sync(root)?;
    let real_root = PathBuf::from(&real_str);
    ensure_tracked_branch(&real_root).await?;
    run_git(&real_root, &["pull", "--ff-only"], GIT_SYNC_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_diff_local(root: &str, segments: &[String], staged: bool) -> Result<GitDiffDto> {
    assert_valid_segments(segments)?;
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let rel = abs
        .strip_prefix(&real_root)
        .map_err(|_| ResourceError::path_outside_root("路径越出 workspace 根目录"))?;
    let rel_str = path_to_utf8(rel);
    let mut args = vec!["diff", "--no-color"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    if !rel_str.is_empty() {
        args.push(&rel_str);
    }
    let patch = run_git(&real_root, &args, GIT_TIMEOUT, true).await?;
    Ok(GitDiffDto {
        supported: true,
        status: if staged { "staged" } else { "unstaged" }.to_string(),
        patch,
    })
}

pub async fn git_stage_local(root: &str, segments: &[String]) -> Result<()> {
    assert_valid_segments(segments)?;
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let rel = abs
        .strip_prefix(&real_root)
        .map_err(|_| ResourceError::path_outside_root("路径越出 workspace 根目录"))?;
    let rel_str = if rel.as_os_str().is_empty() {
        ".".to_string()
    } else {
        path_to_utf8(rel)
    };
    run_git(&real_root, &["add", "--", &rel_str], GIT_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_unstage_local(root: &str, segments: &[String]) -> Result<()> {
    assert_valid_segments(segments)?;
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let rel = abs
        .strip_prefix(&real_root)
        .map_err(|_| ResourceError::path_outside_root("路径越出 workspace 根目录"))?;
    let rel_str = if rel.as_os_str().is_empty() {
        ".".to_string()
    } else {
        path_to_utf8(rel)
    };
    run_git(
        &real_root,
        &["restore", "--staged", "--", &rel_str],
        GIT_TIMEOUT,
        false,
    )
    .await?;
    Ok(())
}

pub async fn git_commit_local(root: &str, message: &str) -> Result<()> {
    if message.trim().is_empty() {
        return Err(ResourceError::bad_request("提交信息不能为空"));
    }
    let real_str = realize_sync(root)?;
    let real_root = PathBuf::from(&real_str);
    run_git(&real_root, &["commit", "-m", message], GIT_TIMEOUT, false).await?;
    Ok(())
}

async fn read_pipe_all<R: AsyncReadExt + Unpin>(pipe: Option<R>) -> Vec<u8> {
    let Some(mut reader) = pipe else {
        return Vec::new();
    };
    let mut buf = Vec::new();
    let _ = reader.read_to_end(&mut buf).await;
    buf
}

struct ProcessGroupGuard {
    pgid: Option<u32>,
}

impl ProcessGroupGuard {
    fn new(pgid: Option<u32>) -> Self {
        Self { pgid }
    }

    fn disarm(&mut self) {
        self.pgid = None;
    }
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pgid.take() {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            // 超时、Cancel 或连接断开导致 future 被 drop 时，强杀整个进程组。
            unsafe {
                kill(-(pid as i32), 9);
            }
        }
    }
}

async fn kill_process_group_and_reap(child: &mut Child, guard: &mut ProcessGroupGuard) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        unsafe {
            kill(-(pid as i32), 9);
        }
    }
    guard.disarm();
    let _ = child.kill().await;
    let _ = child.wait().await;
}

pub async fn exec_local(
    root: &str,
    segments: &[String],
    command: &str,
    args: &[String],
    timeout_ms: Option<u64>,
) -> Result<ExecOutput> {
    if command.trim().is_empty() {
        return Err(ResourceError::bad_request("command 不能为空"));
    }
    let (_, cwd) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&cwd).map_err(|e| map_io_error(&e, segments))?;
    if !meta.is_dir() {
        return Err(ResourceError::not_dir("exec 工作目录必须是目录"));
    }
    let _permit = match timeout(Duration::from_secs(2), exec_semaphore().acquire()).await {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => return Err(ResourceError::io(500, "exec 信号量已关闭")),
        Err(_) => {
            exec_metrics()
                .rejected_backpressure
                .fetch_add(1, Ordering::Relaxed);
            return Err(ResourceError::io(429, "exec 并发已满，请稍后重试"));
        }
    };
    let _active_guard = ActiveExecGuard::enter();

    let dur = Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_EXEC_TIMEOUT.as_millis() as u64).min(120_000));
    let mut cmd = Command::new(command);
    cmd.args(args)
        .current_dir(&cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = cmd
        .spawn()
        .map_err(|e| ResourceError::io(500, format!("启动命令失败：{e}")))?;
    let mut pg_guard = ProcessGroupGuard::new(child.id());

    let stdout_task = tokio::spawn(read_pipe_all(child.stdout.take()));
    let stderr_task = tokio::spawn(read_pipe_all(child.stderr.take()));

    match timeout(dur, child.wait()).await {
        Ok(res) => {
            pg_guard.disarm();
            let status = res.map_err(|e| ResourceError::io(500, format!("执行失败：{e}")))?;
            let stdout = stdout_task.await.unwrap_or_default();
            let stderr = stderr_task.await.unwrap_or_default();
            let stdout_slice = &stdout[..stdout.len().min(MAX_EXEC_OUTPUT_BYTES)];
            let stderr_slice = &stderr[..stderr.len().min(MAX_EXEC_OUTPUT_BYTES)];
            exec_metrics().succeeded.fetch_add(1, Ordering::Relaxed);
            Ok(ExecOutput {
                exit_code: status.code().unwrap_or(-1),
                stdout: String::from_utf8_lossy(stdout_slice).into_owned(),
                stderr: String::from_utf8_lossy(stderr_slice).into_owned(),
                timed_out: false,
            })
        }
        Err(_) => {
            kill_process_group_and_reap(&mut child, &mut pg_guard).await;
            stdout_task.abort();
            stderr_task.abort();
            exec_metrics().timed_out.fetch_add(1, Ordering::Relaxed);
            Ok(ExecOutput {
                exit_code: -1,
                stdout: String::new(),
                stderr: format!("命令执行超时（{}ms）", dur.as_millis()),
                timed_out: true,
            })
        }
    }
}

#[cfg(target_os = "linux")]
fn read_proc_env_value(pid: u32, key: &str) -> Option<String> {
    let raw = fs::read(format!("/proc/{pid}/environ")).ok()?;
    let prefix = format!("{key}=");
    for item in raw.split(|&b| b == 0) {
        if let Ok(s) = std::str::from_utf8(item) {
            if let Some(val) = s.strip_prefix(&prefix) {
                let trimmed = val.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

/// 原生扫描 `/proc/<pid>/fd/*`，找出持有目标目录 `<conversationId>.lock` 的活跃进程。
/// 纯文件系统读取，不派生任何子进程。
pub fn scan_presence_locks_sync(root: &str, segments: &[String]) -> Result<Vec<PresenceLockEntry>> {
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (root, segments);
        return Ok(Vec::new());
    }
    #[cfg(target_os = "linux")]
    {
        let (_, presence_dir) = resolve_inside_root(root, segments)?;
        if !presence_dir.is_dir() {
            return Ok(Vec::new());
        }
        let prefix = format!("{}/", presence_dir.to_string_lossy().trim_end_matches('/'));
        let mut seen = std::collections::HashSet::new();
        let mut results = Vec::new();
        let Ok(proc_entries) = fs::read_dir("/proc") else {
            return Ok(results);
        };
        let self_pid = std::process::id();

        for entry in proc_entries.flatten() {
            let name = entry.file_name();
            let Some(pid_str) = name.to_str() else {
                continue;
            };
            let Ok(pid) = pid_str.parse::<u32>() else {
                continue;
            };
            if pid == 0 || pid == self_pid {
                continue;
            }
            let Ok(fds) = fs::read_dir(format!("/proc/{pid}/fd")) else {
                continue;
            };
            for fd in fds.flatten() {
                let Ok(target) = fs::read_link(fd.path()) else {
                    continue;
                };
                let target_str = target.to_string_lossy();
                let Some(rest) = target_str.strip_prefix(&prefix) else {
                    continue;
                };
                let Some(id) = rest.strip_suffix(".lock") else {
                    continue;
                };
                if id.is_empty() || !seen.insert(id.to_string()) {
                    continue;
                }
                let cwd = fs::read_link(format!("/proc/{pid}/cwd"))
                    .ok()
                    .map(|p| p.to_string_lossy().into_owned());
                results.push(PresenceLockEntry {
                    conversation_id: id.to_string(),
                    pid,
                    tmux_pane: read_proc_env_value(pid, "TMUX_PANE"),
                    cwd,
                });
            }
        }
        Ok(results)
    }
}

/// Dispatch any `Request` locally (used by both `LocalBackend` and `ursi-agent`).
pub async fn dispatch_local(req: Request) -> Result<Response> {
    match req {
        Request::Realize { root } => {
            let path = tokio::task::spawn_blocking(move || realize_sync(&root))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Realize(path))
        }
        Request::Browse { root } => {
            let out = tokio::task::spawn_blocking(move || browse_sync(&root))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Browse(out))
        }
        Request::CreateDir { root, name } => {
            let out = tokio::task::spawn_blocking(move || create_dir_sync(&root, &name))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::CreateDir(out))
        }
        Request::List { root, segments } => {
            let entries = tokio::task::spawn_blocking(move || list_sync(&root, &segments))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::List(entries))
        }
        Request::Read { root, segments } => {
            let out = tokio::task::spawn_blocking(move || read_sync(&root, &segments))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Read(out))
        }
        Request::Download { root, segments } => {
            Ok(Response::Download(download_local(&root, &segments).await?))
        }
        Request::Write {
            root,
            segments,
            content,
            options,
        } => {
            let out = tokio::task::spawn_blocking(move || {
                write_sync(&root, &segments, &content, &options)
            })
            .await
            .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Write(out))
        }
        Request::Stat { root, segments } => {
            let out = tokio::task::spawn_blocking(move || stat_sync(&root, &segments))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Stat(out))
        }
        Request::Mkdir { root, segments } => {
            let out = tokio::task::spawn_blocking(move || mkdir_sync(&root, &segments))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Mkdir(out))
        }
        Request::Rename {
            root,
            segments,
            new_name,
        } => {
            let out = tokio::task::spawn_blocking(move || rename_sync(&root, &segments, &new_name))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Rename(out))
        }
        Request::Delete { root, segments } => {
            tokio::task::spawn_blocking(move || delete_sync(&root, &segments))
                .await
                .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::Unit)
        }
        Request::GitStatus { root } => Ok(Response::GitStatus(git_status_local(&root).await?)),
        Request::GitBranches { root } => Ok(Response::GitBranches(git_branches_local(&root).await?)),
        Request::GitPush { root } => {
            git_push_local(&root).await?;
            Ok(Response::Unit)
        }
        Request::GitPull { root } => {
            git_pull_local(&root).await?;
            Ok(Response::Unit)
        }
        Request::GitDiff {
            root,
            segments,
            staged,
        } => Ok(Response::GitDiff(git_diff_local(&root, &segments, staged).await?)),
        Request::GitStage { root, segments } => {
            git_stage_local(&root, &segments).await?;
            Ok(Response::Unit)
        }
        Request::GitUnstage { root, segments } => {
            git_unstage_local(&root, &segments).await?;
            Ok(Response::Unit)
        }
        Request::GitCommit { root, message } => {
            git_commit_local(&root, &message).await?;
            Ok(Response::Unit)
        }
        Request::Exec {
            root,
            segments,
            command,
            args,
            timeout_ms,
        } => Ok(Response::Exec(
            exec_local(&root, &segments, &command, &args, timeout_ms).await?,
        )),
        Request::SqliteQuery {
            root,
            segments,
            sql,
            params,
        } => {
            let out = tokio::task::spawn_blocking(move || {
                sqlite_query_sync(&root, &segments, &sql, &params)
            })
            .await
            .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::SqliteQuery(out))
        }
        Request::ScanPresenceLocks { root, segments } => {
            let out = tokio::task::spawn_blocking(move || {
                scan_presence_locks_sync(&root, &segments)
            })
            .await
            .map_err(|e| ResourceError::io(500, e.to_string()))??;
            Ok(Response::PresenceLocks(out))
        }
        Request::WatchOpen { .. }
        | Request::WatchAgySessions { .. }
        | Request::PtyOpen { .. } => Err(ResourceError::bad_request(
            "流式请求必须通过 open_stream 调用",
        )),
    }
}

pub fn sqlite_query_sync(
    root: &str,
    segments: &[String],
    sql: &str,
    params: &[SqlValue],
) -> Result<SqliteQueryOutput> {
    if sql.trim().is_empty() {
        return Err(ResourceError::bad_request("SQL 不能为空"));
    }
    let (_, target) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&target).map_err(|e| map_io_error(&e, segments))?;
    if !meta.is_file() {
        return Err(ResourceError::bad_request("SQLite 目标必须是文件"));
    }
    let conn = Connection::open_with_flags(
        &target,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| ResourceError::io(500, format!("打开 SQLite 失败：{e}")))?;
    let _ = conn.busy_timeout(Duration::from_millis(2000));
    let _ = conn.pragma_update(None, "query_only", true);

    let mut stmt = conn
        .prepare(sql)
        .map_err(|e| ResourceError::bad_request(format!("SQL 语法或表错误：{e}")))?;
    let col_count = stmt.column_count();
    let columns: Vec<String> = (0..col_count)
        .map(|i| stmt.column_name(i).unwrap_or("").to_string())
        .collect();

    let rusqlite_params: Vec<rusqlite::types::Value> = params
        .iter()
        .map(|p| match p {
            SqlValue::Null => rusqlite::types::Value::Null,
            SqlValue::Int(i) => rusqlite::types::Value::Integer(*i),
            SqlValue::Float(f) => rusqlite::types::Value::Real(*f),
            SqlValue::Text(s) => rusqlite::types::Value::Text(s.clone()),
            SqlValue::Blob(b) => rusqlite::types::Value::Blob(b.clone()),
        })
        .collect();

    let mut rows_iter = stmt
        .query(rusqlite::params_from_iter(rusqlite_params.iter()))
        .map_err(|e| ResourceError::io(500, format!("执行 SQL 查询失败：{e}")))?;

    let mut rows = Vec::new();
    while let Some(row) = rows_iter
        .next()
        .map_err(|e| ResourceError::io(500, format!("读取 SQL 行失败：{e}")))?
    {
        let mut cells = Vec::with_capacity(col_count);
        for i in 0..col_count {
            let val = match row.get_ref(i) {
                Ok(ValueRef::Null) => SqlValue::Null,
                Ok(ValueRef::Integer(n)) => SqlValue::Int(n),
                Ok(ValueRef::Real(f)) => SqlValue::Float(f),
                Ok(ValueRef::Text(bytes)) => {
                    SqlValue::Text(String::from_utf8_lossy(bytes).into_owned())
                }
                Ok(ValueRef::Blob(bytes)) => SqlValue::Blob(bytes.to_vec()),
                Err(_) => SqlValue::Null,
            };
            cells.push(val);
        }
        rows.push(cells);
    }

    Ok(SqliteQueryOutput { columns, rows })
}

pub fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        extern "C" {
            fn kill(pid: i32, sig: i32) -> i32;
        }
        let rc = unsafe { kill(pid as i32, 0) };
        if rc == 0 {
            return true;
        }
        return std::io::Error::last_os_error().raw_os_error() == Some(1); // EPERM
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    }
}

fn read_agy_summaries_json(agy_home: &Path) -> Vec<serde_json::Value> {
    let mut summaries = Vec::new();
    let db_path = agy_home.join("conversation_summaries.db");
    if !db_path.is_file() {
        return summaries;
    }
    let Ok(conn) = Connection::open_with_flags(&db_path, OpenFlags::SQLITE_OPEN_READ_ONLY) else {
        return summaries;
    };
    let _ = conn.busy_timeout(Duration::from_millis(200));
    let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, title, preview, step_count, last_modified_time, \
         last_user_input_time, workspace_uris, status, project_id, agent_name, \
         parent_conversation_id, not_fully_idle \
         FROM conversation_summaries WHERE killed = 0 ORDER BY last_modified_time DESC LIMIT 30",
    ) else {
        return summaries;
    };
    let Ok(mut rows) = stmt.query([]) else {
        return summaries;
    };
    while let Ok(Some(row)) = rows.next() {
        let get_str = |idx: usize| -> String {
            row.get::<_, Option<String>>(idx).ok().flatten().unwrap_or_default()
        };
        let get_i64 = |idx: usize| -> i64 {
            row.get::<_, Option<i64>>(idx).ok().flatten().unwrap_or(0)
        };
        summaries.push(serde_json::json!({
            "conversationId": get_str(0),
            "title": get_str(1),
            "preview": get_str(2),
            "stepCount": get_i64(3),
            "lastModifiedTimeMs": get_i64(4),
            "lastUserInputTimeMs": get_i64(5),
            "workspaceUris": get_str(6),
            "status": get_str(7),
            "projectId": get_str(8),
            "agentName": get_str(9),
            "parentConversationId": get_str(10),
            "notFullyIdle": get_i64(11) != 0,
        }));
    }
    summaries
}

fn read_heartbeat_if_alive(path: &Path, now_ms: i64) -> Option<serde_json::Value> {
    let raw = fs::read_to_string(path).ok()?;
    let val = serde_json::from_str::<serde_json::Value>(&raw).ok()?;
    let pid = val.get("pid").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
    let updated_at = val.get("updatedAt").and_then(|v| v.as_i64()).unwrap_or(0);
    if pid > 0 {
        if !is_pid_alive(pid) {
            return None;
        }
    } else if now_ms - updated_at > 60_000 {
        return None;
    }
    Some(val)
}

pub fn collect_agy_snapshot_json(agy_home: &Path) -> String {
    let summaries = read_agy_summaries_json(agy_home);
    let mut heartbeats = Vec::new();
    let hb_dir = agy_home.join("state").join("running-sessions");
    if let Ok(entries) = fs::read_dir(&hb_dir) {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) == Some("json") {
                if let Some(val) = read_heartbeat_if_alive(&path, now_ms) {
                    heartbeats.push(val);
                }
            }
        }
    }

    serde_json::json!({
        "mode": "snapshot",
        "summaries": summaries,
        "heartbeats": heartbeats,
    })
    .to_string()
}

pub fn open_watch_agy_sessions_local(
    root: &str,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<tokio::task::JoinHandle<()>> {
    let (_, agy_home) = resolve_inside_root(root, &[])?;
    if !agy_home.is_dir() {
        return Err(ResourceError::not_dir("agy_home 必须是目录"));
    }
    let dirty = std::sync::Arc::new(tokio::sync::Notify::new());
    let pending = std::sync::Arc::new(std::sync::Mutex::new((
        false,
        std::collections::HashSet::<PathBuf>::new(),
    )));
    let dirty_cb = std::sync::Arc::clone(&dirty);
    let pending_cb = std::sync::Arc::clone(&pending);

    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(ev) = res else {
            return;
        };
        if matches!(ev.kind, EventKind::Access(_)) {
            return;
        }
        let mut changed = false;
        let Ok(mut guard) = pending_cb.lock() else {
            return;
        };
        for p in &ev.paths {
            let s = p.to_string_lossy();
            if s.ends_with(".json") {
                guard.1.insert(p.clone());
                changed = true;
            } else if s.contains("conversation_summaries.db") {
                guard.0 = true;
                changed = true;
            }
        }
        drop(guard);
        if changed {
            dirty_cb.notify_one();
        }
    })
    .map_err(|e| ResourceError::io(500, format!("创建会话监听失败：{e}")))?;

    let _ = watcher.watch(&agy_home, RecursiveMode::NonRecursive);
    let hb_dir = agy_home.join("state").join("running-sessions");
    if hb_dir.is_dir() {
        let _ = watcher.watch(&hb_dir, RecursiveMode::NonRecursive);
    }

    let handle = tokio::spawn(async move {
        let _keep_watcher = watcher;
        let initial_home = agy_home.clone();
        let initial_json = tokio::task::spawn_blocking(move || collect_agy_snapshot_json(&initial_home))
            .await
            .unwrap_or_default();
        if initial_json.is_empty() || tx.send(StreamEvent::AgySnapshot(initial_json)).is_err() {
            return;
        }
        loop {
            tokio::select! {
                _ = tx.closed() => break,
                _ = dirty.notified() => {
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    let (db_dirty, json_paths) = {
                        let Ok(mut guard) = pending.lock() else {
                            continue;
                        };
                        let db = guard.0;
                        guard.0 = false;
                        let paths = std::mem::take(&mut guard.1);
                        (db, paths)
                    };
                    if !db_dirty && json_paths.is_empty() {
                        continue;
                    }
                    let home = agy_home.clone();
                    let events = tokio::task::spawn_blocking(move || {
                        let mut out = Vec::new();
                        if db_dirty {
                            out.push(serde_json::json!({
                                "mode": "summaries",
                                "summaries": read_agy_summaries_json(&home),
                            }).to_string());
                        }
                        if !json_paths.is_empty() {
                            let now_ms = SystemTime::now()
                                .duration_since(UNIX_EPOCH)
                                .map(|d| d.as_millis() as i64)
                                .unwrap_or(0);
                            let mut upserts = Vec::new();
                            let mut removes = Vec::new();
                            for p in json_paths {
                                if let Some(val) = read_heartbeat_if_alive(&p, now_ms) {
                                    upserts.push(val);
                                } else if let Some(stem) = p.file_stem().and_then(|s| s.to_str()) {
                                    if !stem.is_empty() {
                                        removes.push(stem.to_string());
                                    }
                                }
                            }
                            if !upserts.is_empty() || !removes.is_empty() {
                                out.push(serde_json::json!({
                                    "mode": "delta",
                                    "upsertHeartbeats": upserts,
                                    "removeIds": removes,
                                }).to_string());
                            }
                        }
                        out
                    })
                    .await
                    .unwrap_or_default();

                    for msg in events {
                        if tx.send(StreamEvent::AgySnapshot(msg)).is_err() {
                            return;
                        }
                    }
                }
            }
        }
    });
    Ok(handle)
}

pub fn open_watch_local(
    root: &str,
    segments: &[String],
    recursive: bool,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<tokio::task::JoinHandle<()>> {
    let (_, target) = resolve_inside_root(root, segments)?;
    let _meta = fs::metadata(&target).map_err(|e| map_io_error(&e, segments))?;
    let base_for_rel = target.clone();
    let tx_cb = tx.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        match res {
            Ok(ev) => {
                if matches!(ev.kind, EventKind::Access(_)) {
                    return;
                }
                let kind = match ev.kind {
                    EventKind::Create(_) => WatchEventKind::Create,
                    EventKind::Modify(_) => WatchEventKind::Modify,
                    EventKind::Remove(_) => WatchEventKind::Remove,
                    _ => WatchEventKind::Other,
                };
                let paths = ev
                    .paths
                    .iter()
                    .map(|p| {
                        p.strip_prefix(&base_for_rel)
                            .map(|rel| rel.to_string_lossy().into_owned())
                            .unwrap_or_else(|_| p.to_string_lossy().into_owned())
                    })
                    .collect();
                let _ = tx_cb.send(StreamEvent::Watch(WatchEventDto { kind, paths }));
            }
            Err(err) => {
                let _ = tx_cb.send(StreamEvent::Error(format!("watch error: {err}")));
            }
        }
    })
    .map_err(|e| ResourceError::io(500, format!("创建文件监听失败：{e}")))?;

    let mode = if recursive {
        RecursiveMode::Recursive
    } else {
        RecursiveMode::NonRecursive
    };
    watcher
        .watch(&target, mode)
        .map_err(|e| ResourceError::io(500, format!("启动文件监听失败：{e}")))?;

    let handle = tokio::spawn(async move {
        let _keep_watcher_alive = watcher;
        tx.closed().await;
    });
    Ok(handle)
}

pub fn open_pty_local(
    root: &str,
    segments: &[String],
    command: &str,
    args: &[String],
    cols: u16,
    rows: u16,
    env: &[(String, String)],
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<(mpsc::UnboundedSender<StreamInput>, tokio::task::JoinHandle<()>)> {
    if command.trim().is_empty() {
        return Err(ResourceError::bad_request("command 不能为空"));
    }
    let (_, cwd) = resolve_inside_root(root, segments)?;
    let meta = fs::metadata(&cwd).map_err(|e| map_io_error(&e, segments))?;
    if !meta.is_dir() {
        return Err(ResourceError::not_dir("PTY 工作目录必须是目录"));
    }

    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| ResourceError::io(500, format!("创建 PTY 失败：{e}")))?;

    let mut cmd = CommandBuilder::new(command);
    cmd.args(args);
    cmd.cwd(&cwd);
    for (k, v) in env {
        cmd.env(k, v);
    }

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| ResourceError::io(500, format!("在 PTY 中启动命令失败：{e}")))?;
    drop(pair.slave);

    let mut killer = child.clone_killer();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| ResourceError::io(500, format!("获取 PTY 读取端失败：{e}")))?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| ResourceError::io(500, format!("获取 PTY 写入端失败：{e}")))?;
    let master = pair.master;

    let tx_read = tx.clone();
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if tx_read.send(StreamEvent::PtyData(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    let tx_wait = tx.clone();
    std::thread::spawn(move || {
        let code = child
            .wait()
            .ok()
            .map(|status| status.exit_code() as i32);
        let _ = tx_wait.send(StreamEvent::PtyExit(code));
    });

    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<StreamInput>();
    let handle = tokio::spawn(async move {
        let _master_keep = master;
        while let Some(msg) = input_rx.recv().await {
            match msg {
                StreamInput::PtyWrite(data) => {
                    if writer.write_all(&data).is_err() {
                        break;
                    }
                    let _ = writer.flush();
                }
                StreamInput::PtyResize { cols, rows } => {
                    let _ = _master_keep.resize(PtySize {
                        rows: rows.max(2),
                        cols: cols.max(2),
                        pixel_width: 0,
                        pixel_height: 0,
                    });
                }
            }
        }
        let _ = killer.kill();
    });

    Ok((input_tx, handle))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_local_timeout_kills_process_group() {
        let dir = std::env::temp_dir().join(format!("ursi-exec-timeout-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pid_file = dir.join("child.pid");
        let script = format!("sleep 30 & echo $! > {}; wait", pid_file.display());

        let out = exec_local(
            dir.to_str().unwrap(),
            &[],
            "sh",
            &["-c".to_string(), script],
            Some(150),
        )
        .await
        .expect("exec_local should return timeout output");

        assert!(out.timed_out, "expected timed_out=true");
        if let Ok(raw) = fs::read_to_string(&pid_file) {
            let pid = raw.trim();
            assert!(!pid.is_empty());
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert!(
                !Path::new(&format!("/proc/{pid}")).exists(),
                "grandchild process {pid} should be killed on timeout"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_local_abort_kills_process_group() {
        let dir = std::env::temp_dir().join(format!("ursi-exec-abort-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pid_file = dir.join("child.pid");
        let script = format!("sleep 30 & echo $! > {}; wait", pid_file.display());
        let dir_str = dir.to_str().unwrap().to_string();

        let handle = tokio::spawn(async move {
            let _ = exec_local(&dir_str, &[], "sh", &["-c".to_string(), script], Some(10_000)).await;
        });

        for _ in 0..40 {
            if pid_file.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        handle.abort();
        let _ = handle.await;

        if let Ok(raw) = fs::read_to_string(&pid_file) {
            let pid = raw.trim();
            if !pid.is_empty() {
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert!(
                    !Path::new(&format!("/proc/{pid}")).exists(),
                    "grandchild process {pid} should be killed on task abort"
                );
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_local_concurrent_timeout_and_leak_regression() {
        let dir = std::env::temp_dir().join(format!("ursi-exec-perf-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let pids_file = dir.join("pids.txt");
        let before = exec_metrics_snapshot();
        let started_at = std::time::Instant::now();

        let mut handles = Vec::new();
        for idx in 0..32 {
            let dir_str = dir.to_str().unwrap().to_string();
            let script = format!("sleep 30 & echo $! >> {}; wait", pids_file.display());
            handles.push(tokio::spawn(async move {
                let res = exec_local(
                    &dir_str,
                    &[],
                    "sh",
                    &["-c".to_string(), script],
                    Some(120),
                )
                .await;
                (idx, res)
            }));
        }

        let mut timed_out_count = 0usize;
        for h in handles {
            let (_idx, res) = h.await.unwrap();
            let out = res.expect("32 concurrent 120ms timeouts should complete within 2s semaphore wait");
            if out.timed_out {
                timed_out_count += 1;
            }
        }

        let elapsed = started_at.elapsed();
        assert_eq!(timed_out_count, 32);
        assert!(
            elapsed < Duration::from_secs(3),
            "expected bounded concurrent timeout batch < 3s, got {elapsed:?}"
        );

        let after = exec_metrics_snapshot();
        assert_eq!(after.active, 0, "no active exec should remain");
        assert!(after.timed_out >= before.timed_out + 32);

        if let Ok(raw) = fs::read_to_string(&pids_file) {
            tokio::time::sleep(Duration::from_millis(50)).await;
            for pid in raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
                assert!(
                    !Path::new(&format!("/proc/{pid}")).exists(),
                    "leaked grandchild process {pid} found in /proc"
                );
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn scan_presence_locks_detects_open_lock_without_spawning() {
        let dir = std::env::temp_dir().join(format!("ursi-presence-scan-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let presence = dir.join("presence");
        fs::create_dir_all(&presence).unwrap();
        let lock_path = presence.join("conv-test-123.lock");

        let mut child = std::process::Command::new("sh")
            .args(["-c", &format!("exec 9>\"{}\"; sleep 10", lock_path.display())])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();

        let mut found = Vec::new();
        for _ in 0..20 {
            found = scan_presence_locks_sync(dir.to_str().unwrap(), &["presence".to_string()])
                .unwrap();
            if !found.is_empty() {
                break;
            }
            std::thread::sleep(Duration::from_millis(20));
        }

        let _ = child.kill();
        let _ = child.wait();
        let _ = fs::remove_dir_all(&dir);

        assert_eq!(found.len(), 1);
        assert_eq!(found[0].conversation_id, "conv-test-123");
        assert_eq!(found[0].pid, child.id());
    }
}
