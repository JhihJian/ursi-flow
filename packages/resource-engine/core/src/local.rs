//! 本机实现：直接走系统调用。`ursi-agent` 在远端用的也是这一套，所以这里不区分
//! 「本机」与「对端」，两者是同一个进程的同一份代码。

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use notify::{EventKind, RecursiveMode, Watcher};
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use rusqlite::{types::ValueRef, Connection, OpenFlags};
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::{mpsc, Semaphore};
use tokio::time::timeout;

use crate::error::{ResourceError, Result};
use crate::path_guard::{map_io_error, path_to_utf8, resolve_cwd, resolve_inside_root, resolve_root};
use crate::protocol::{Request, Response};
use crate::types::{
    BrowseOutput, DownloadOutput, EntryDto, EntryType, ExecOutput, GitBranchNodeDto,
    GitBranchNodeKind, GitBranchesDto, GitChangeDto, GitChangeKind, GitDiffDto, GitStatusDto,
    FileContentDelta, ReadOutput, SqlValue, SqliteQueryOutput, StreamEvent, StreamInput,
    WatchEventDto, WatchEventKind, WriteOptions, WriteOutput,
};
use crate::types::{StreamHandle, StreamInputSender};

const TEXT_LIMIT_BYTES: u64 = 2 * 1024 * 1024;
const DOWNLOAD_LIMIT_BYTES: u64 = 30 * 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(5);
const GIT_SYNC_TIMEOUT: Duration = Duration::from_secs(60);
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

#[derive(Default)]
struct ExecMetrics {
    started: AtomicU64,
    succeeded: AtomicU64,
    timed_out: AtomicU64,
    rejected_backpressure: AtomicU64,
    active: AtomicUsize,
}

fn exec_metrics() -> &'static ExecMetrics {
    static METRICS: OnceLock<ExecMetrics> = OnceLock::new();
    METRICS.get_or_init(ExecMetrics::default)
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

pub fn realize(root: &str) -> Result<String> {
    let real = resolve_root(root)?;
    if !real.is_dir() {
        return Err(ResourceError::bad_request(format!("不是目录：{}", path_to_utf8(&real))));
    }
    Ok(path_to_utf8(&real))
}

pub fn browse(root: &str) -> Result<BrowseOutput> {
    let real = resolve_root(root)?;
    if !real.is_dir() {
        return Err(ResourceError::bad_request(format!("不是目录：{}", path_to_utf8(&real))));
    }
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
    if segments.is_empty() {
        return Err(ResourceError::bad_request("read 需要文件路径"));
    }
    let abs = resolve_inside_root(root, segments)?.1;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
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
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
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
    if segments.is_empty() {
        return Err(ResourceError::bad_request("write 需要文件路径"));
    }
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
    Ok(WriteOutput { mtime: mtime_ms(&meta) })
}

pub fn stat(root: &str, segments: &[String]) -> Result<EntryDto> {
    let abs = resolve_inside_root(root, segments)?.1;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    let name = abs
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    Ok(entry_from_meta(name, &meta))
}

pub fn mkdir(root: &str, segments: &[String]) -> Result<EntryDto> {
    if segments.is_empty() {
        return Err(ResourceError::bad_request("mkdir 需要目录名"));
    }
    let abs = resolve_inside_root(root, segments)?.1;
    fs::create_dir(&abs).map_err(|e| map_io_error(&e, segments))?;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    Ok(entry_from_meta(segments.last().cloned().unwrap_or_default(), &meta))
}

pub fn rename(root: &str, segments: &[String], new_name: &str) -> Result<EntryDto> {
    if segments.is_empty() {
        return Err(ResourceError::bad_request("rename 需要条目路径"));
    }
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
    if segments.is_empty() {
        return Err(ResourceError::bad_request("不能删除 workspace 根目录"));
    }
    let abs = resolve_inside_root(root, segments)?.1;
    let meta = fs::metadata(&abs).map_err(|e| map_io_error(&e, segments))?;
    if meta.is_dir() {
        fs::remove_dir_all(&abs).map_err(|e| map_io_error(&e, segments))
    } else {
        fs::remove_file(&abs).map_err(|e| map_io_error(&e, segments))
    }
}

// ---------------- SQLite ----------------

pub fn sqlite_query(root: &str, segments: &[String], sql: &str, params: &[SqlValue]) -> Result<SqliteQueryOutput> {
    if sql.trim().is_empty() {
        return Err(ResourceError::bad_request("SQL 不能为空"));
    }
    let target = resolve_inside_root(root, segments)?.1;
    if !target.is_file() {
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
    let columns: Vec<String> = (0..stmt.column_count())
        .map(|i| stmt.column_name(i).unwrap_or("").to_string())
        .collect();
    let params: Vec<rusqlite::types::Value> = params
        .iter()
        .map(|p| match p {
            SqlValue::Null => rusqlite::types::Value::Null,
            SqlValue::Int(i) => rusqlite::types::Value::Integer(*i),
            SqlValue::Float(f) => rusqlite::types::Value::Real(*f),
            SqlValue::Text(s) => rusqlite::types::Value::Text(s.clone()),
            SqlValue::Blob(b) => rusqlite::types::Value::Blob(b.clone()),
        })
        .collect();
    let mut rows = stmt
        .query(rusqlite::params_from_iter(params.iter()))
        .map_err(|e| ResourceError::io(500, format!("执行 SQL 查询失败：{e}")))?;
    let mut out = Vec::new();
    while let Some(row) = rows
        .next()
        .map_err(|e| ResourceError::io(500, format!("读取 SQL 行失败：{e}")))?
    {
        let mut cells = Vec::with_capacity(columns.len());
        for i in 0..columns.len() {
            cells.push(match row.get_ref(i) {
                Ok(ValueRef::Null) => SqlValue::Null,
                Ok(ValueRef::Integer(n)) => SqlValue::Int(n),
                Ok(ValueRef::Real(f)) => SqlValue::Float(f),
                Ok(ValueRef::Text(bytes)) => SqlValue::Text(String::from_utf8_lossy(bytes).into_owned()),
                Ok(ValueRef::Blob(bytes)) => SqlValue::Blob(bytes.to_vec()),
                Err(_) => SqlValue::Null,
            });
        }
        out.push(cells);
    }
    Ok(SqliteQueryOutput { columns, rows: out })
}

// ---------------- Git ----------------

/// 跑一条 git 命令，失败时的错误统一是 `git_unavailable`，消息取 stderr 第一行。
async fn git(cwd: &Path, args: &[&str], timeout_dur: Duration, no_locks: bool) -> Result<String> {
    let mut cmd = Command::new("git");
    if no_locks {
        cmd.arg("--no-optional-locks");
    }
    cmd.arg("-c")
        .arg("core.quotepath=false")
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("LC_ALL", "C")
        .env("GIT_TERMINAL_PROMPT", "0");
    if std::env::var_os("GIT_SSH_COMMAND").is_none() {
        cmd.env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes");
    }
    let fail = |msg: String| ResourceError::git_unavailable(msg);
    let child = cmd
        .spawn()
        .map_err(|e| fail(if e.kind() == std::io::ErrorKind::NotFound {
            "git 命令不存在".to_string()
        } else {
            e.to_string()
        }))?;
    let output = match timeout(timeout_dur, child.wait_with_output()).await {
        Ok(res) => res.map_err(|e| fail(e.to_string()))?,
        Err(_) => return Err(fail("git 执行超时".to_string())),
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(fail(
            stderr
                .lines()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("git 执行失败")
                .to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

fn not_repo(err: &ResourceError) -> bool {
    let m = err.message.to_lowercase();
    m.contains("not a git repository") || m.contains("fatal")
}

/// 把 `git status --porcelain=v1 -z --branch` 的输出拆成（分支行, 条目记录）。
fn split_status(out: &str) -> Result<(Option<String>, Vec<String>)> {
    let mut parts: Vec<String> = out.split('\0').map(str::to_string).collect();
    let branch = if parts.first().is_some_and(|p| p.starts_with("## ")) {
        Some(parts.remove(0))
    } else {
        None
    };
    if parts.last().is_some_and(String::is_empty) {
        parts.pop();
    }
    for field in &parts {
        if field.contains('\n') {
            return Err(ResourceError::git_unavailable("porcelain 输出含换行分隔，git 版本过旧"));
        }
    }
    Ok((branch, parts))
}

/// 解析 `## main...origin/main [ahead 1, behind 2]` 这一行。
fn parse_branch_line(line: &str) -> (Option<String>, Option<String>, u32, u32) {
    let body = line.strip_prefix("## ").unwrap_or(line);
    if body == "HEAD (no branch)" {
        return (None, None, 0, 0);
    }
    if let Some(branch) = body.strip_prefix("No commits yet on ") {
        return (Some(branch.to_string()), None, 0, 0);
    }
    let Some(dots) = body.find("...") else {
        return (body.split_whitespace().next().map(str::to_string), None, 0, 0);
    };
    let (branch, rest) = (&body[..dots], &body[dots + 3..]);
    let (upstream, bracket) = match rest.find(" [") {
        Some(idx) => (&rest[..idx], Some(&rest[idx + 2..rest.len().saturating_sub(1)])),
        None => (rest, None),
    };
    let (mut ahead, mut behind) = (0, 0);
    if let Some(counts) = bracket {
        for part in counts.split(',') {
            if let Some(n) = part.trim().strip_prefix("ahead ") {
                ahead = n.parse().unwrap_or(0);
            } else if let Some(n) = part.trim().strip_prefix("behind ") {
                behind = n.parse().unwrap_or(0);
            }
        }
    }
    (Some(branch.to_string()), Some(upstream.to_string()), ahead, behind)
}

fn repo_segments(path: &str) -> Result<Vec<String>> {
    let segs: Vec<String> = path.split('/').map(str::to_string).collect();
    for seg in &segs {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains(['/', '\\', '\0']) {
            return Err(ResourceError::git_unavailable(format!("git 返回了非法路径段：{seg:?}")));
        }
    }
    Ok(segs)
}

/// 解析 porcelain 条目：`XY path`，重命名/拷贝多一条旧路径记录，`?? dir/` 是未跟踪目录。
fn parse_changes(fields: &[String]) -> Result<Vec<GitChangeDto>> {
    let mut changes = Vec::new();
    let mut i = 0;
    while i < fields.len() {
        let field = &fields[i];
        let bytes = field.as_bytes();
        if bytes.len() < 4 || bytes[2] != b' ' {
            i += 1;
            continue;
        }
        let (index, worktree) = (bytes[0] as char, bytes[1] as char);
        let repo_path = &field[3..];
        if index == 'R' || index == 'C' {
            i += 1;
        }
        let is_dir = index == '?' && worktree == '?' && repo_path.ends_with('/');
        let normalized = repo_path.strip_suffix('/').unwrap_or(repo_path);
        changes.push(GitChangeDto {
            path: repo_segments(normalized)?,
            index: index.to_string(),
            worktree: worktree.to_string(),
            kind: if is_dir { GitChangeKind::Dir } else { GitChangeKind::File },
        });
        i += 1;
    }
    Ok(changes)
}

/// 把仓库根下的路径换算成 workspace 根下的段，不在 workspace 内的变更丢弃。
fn map_changes(real_root: &Path, repo_root: &Path, changes: Vec<GitChangeDto>) -> Result<Vec<GitChangeDto>> {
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
            path: repo_segments(&segs.join("/"))?,
            ..change
        });
    }
    Ok(mapped)
}

/// 每行 `增加\t删除\t路径`，二进制文件是 `-\t-` 不计。
fn numstat_totals(numstat: &str) -> (u32, u32) {
    let (mut additions, mut deletions) = (0u32, 0u32);
    for line in numstat.lines() {
        let mut parts = line.split('\t');
        let (Some(a), Some(d), Some(_)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        additions = additions.saturating_add(a.parse().unwrap_or(0));
        deletions = deletions.saturating_add(d.parse().unwrap_or(0));
    }
    (additions, deletions)
}

/// 当前分支与上游信息。不是仓库、detached 或无上游时返回 `git_unavailable`。
async fn head_info(real_root: &Path) -> Result<(Option<String>, Option<String>)> {
    let status = git(real_root, &["status", "--porcelain=v1", "-z", "--branch"], GIT_TIMEOUT, true).await?;
    let (branch_line, _) = split_status(&status)?;
    let (branch, upstream, _, _) = parse_branch_line(branch_line.as_deref().unwrap_or(""));
    match (branch, upstream) {
        (Some(b), Some(u)) => Ok((Some(b), Some(u))),
        (None, _) => Err(ResourceError::git_unavailable("detached HEAD 无法同步")),
        (_, None) => Err(ResourceError::git_unavailable("当前分支没有上游，无法同步")),
    }
}

pub async fn git_status(root: &str) -> Result<GitStatusDto> {
    let real_root = resolve_root(root)?;
    // 四条命令互不依赖，一起发：status 与 rev-parse 判定是否仓库，numstat 与 log 只是补充信息
    let pathspec = path_to_utf8(&real_root);
    let numstat_args = ["diff", "HEAD", "--numstat", "--", pathspec.as_str()];
    let status_f = git(&real_root, &["status", "--porcelain=v1", "-z", "--branch"], GIT_TIMEOUT, true);
    let toplevel_f = git(&real_root, &["rev-parse", "--show-toplevel"], GIT_TIMEOUT, true);
    let numstat_f = git(&real_root, &numstat_args, GIT_TIMEOUT, true);
    let log_f = git(&real_root, &["log", "-1", "--format=%s"], GIT_TIMEOUT, true);
    let (status, toplevel, numstat, log) = tokio::join!(status_f, toplevel_f, numstat_f, log_f);
    let pair = status.and_then(|s| toplevel.map(|t| (s, t)));
    let (status, toplevel) = match pair {
        Ok(v) => v,
        Err(e) => return if not_repo(&e) { Ok(GitStatusDto::default()) } else { Err(e) },
    };
    let toplevel = toplevel.trim().to_string();
    let (branch_line, fields) = split_status(&status)?;
    let (branch, upstream, ahead, behind) = parse_branch_line(branch_line.as_deref().unwrap_or(""));
    let (additions, deletions) = numstat_totals(numstat.as_deref().unwrap_or_default());
    Ok(GitStatusDto {
        is_repo: true,
        root: Some(toplevel.clone()),
        branch,
        upstream,
        ahead,
        behind,
        latest_commit_title: log.ok().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
        changes: map_changes(&real_root, Path::new(&toplevel), parse_changes(&fields)?)?,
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

/// 把 `a/b/c` 这样的分支名按 `/` 折叠成目录树，目录在前、分支在后，各自按名排序。
fn build_branch_tree(refs: Vec<BranchRef>) -> Vec<GitBranchNodeDto> {
    #[derive(Default)]
    struct Bucket {
        dirs: BTreeMap<String, Bucket>,
        leaves: Vec<GitBranchNodeDto>,
    }
    fn insert<'a>(bucket: &mut Bucket, parts: &[&'a str], r: &'a BranchRef) {
        if let Some((head, tail @ [..])) = parts.split_first() {
            if tail.is_empty() {
                bucket.leaves.push(GitBranchNodeDto {
                    name: head.to_string(),
                    kind: GitBranchNodeKind::Branch,
                    hash: Some(r.hash.clone()),
                    current: Some(r.current),
                    upstream: (!r.upstream.is_empty()).then_some(r.upstream.clone()),
                    children: None,
                });
                return;
            }
            insert(bucket.dirs.entry(head.to_string()).or_default(), tail, r);
        }
    }
    fn into_nodes(bucket: Bucket) -> Vec<GitBranchNodeDto> {
        let mut out: Vec<_> = bucket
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
    let mut root = Bucket::default();
    for r in &refs {
        let parts: Vec<&str> = r.short_name.split('/').collect();
        insert(&mut root, &parts, r);
    }
    into_nodes(root)
}

pub async fn git_branches(root: &str) -> Result<GitBranchesDto> {
    let real_root = resolve_root(root)?;
    let status_f = git(&real_root, &["status", "--porcelain=v1", "-z", "--branch"], GIT_TIMEOUT, true);
    let refs_f = git(
        &real_root,
        &["for-each-ref", "--format=%(refname)|%(objectname:short)|%(upstream:short)|%(HEAD)", "refs/heads", "refs/remotes"],
        GIT_TIMEOUT,
        true,
    );
    let (status, refs) = tokio::join!(status_f, refs_f);
    let (status, refs) = match status.and_then(|s| refs.map(|r| (s, r))) {
        Ok(v) => v,
        Err(e) => return if not_repo(&e) { Ok(GitBranchesDto::default()) } else { Err(e) },
    };
    let (branch_line, _) = split_status(&status)?;
    let branch = parse_branch_line(branch_line.as_deref().unwrap_or("")).0;
    let (mut locals, mut remotes) = (Vec::new(), Vec::new());
    for line in refs.lines() {
        let mut parts = line.splitn(4, '|');
        let (Some(refname), hash, upstream, head) = (
            parts.next(),
            parts.next().unwrap_or("").to_string(),
            parts.next().unwrap_or("").to_string(),
            parts.next().unwrap_or("").trim() == "*",
        ) else {
            continue;
        };
        let r = |short: &str| BranchRef {
            short_name: short.to_string(),
            hash: hash.clone(),
            upstream: upstream.clone(),
            current: head,
        };
        if let Some(short) = refname.strip_prefix("refs/heads/") {
            locals.push(r(short));
        } else if let Some(short) = refname.strip_prefix("refs/remotes/") {
            if short != "HEAD" && !short.ends_with("/HEAD") {
                remotes.push(r(short));
            }
        }
    }
    Ok(GitBranchesDto {
        is_repo: true,
        branch,
        locals: build_branch_tree(locals),
        remotes: build_branch_tree(remotes),
    })
}

pub async fn git_push(root: &str) -> Result<()> {
    let real_root = resolve_root(root)?;
    head_info(&real_root).await?;
    git(&real_root, &["push"], GIT_SYNC_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_pull(root: &str) -> Result<()> {
    let real_root = resolve_root(root)?;
    head_info(&real_root).await?;
    git(&real_root, &["pull", "--ff-only"], GIT_SYNC_TIMEOUT, false).await?;
    Ok(())
}

/// workspace 内一段路径相对 workspace 根的 pathspec（git 在 workspace 根下跑）。
fn repo_pathspec(root: &str, segments: &[String], empty: &str) -> Result<(PathBuf, String)> {
    let (real_root, abs) = resolve_inside_root(root, segments)?;
    let rel = abs
        .strip_prefix(&real_root)
        .map_err(|_| ResourceError::path_outside_root("路径越出 workspace 根目录"))?;
    let rel_str = if rel.as_os_str().is_empty() { empty } else { "" };
    Ok((real_root, if rel_str.is_empty() { path_to_utf8(rel) } else { rel_str.to_string() }))
}

pub async fn git_diff(root: &str, segments: &[String], staged: bool) -> Result<GitDiffDto> {
    let (real_root, rel) = repo_pathspec(root, segments, "")?;
    let mut args = vec!["diff", "--no-color"];
    if staged {
        args.push("--cached");
    }
    args.push("--");
    if !rel.is_empty() {
        args.push(&rel);
    }
    let patch = git(&real_root, &args, GIT_TIMEOUT, true).await?;
    Ok(GitDiffDto {
        supported: true,
        status: if staged { "staged" } else { "unstaged" }.to_string(),
        patch,
    })
}

pub async fn git_stage(root: &str, segments: &[String]) -> Result<()> {
    let (real_root, rel) = repo_pathspec(root, segments, ".")?;
    git(&real_root, &["add", "--", &rel], GIT_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_unstage(root: &str, segments: &[String]) -> Result<()> {
    let (real_root, rel) = repo_pathspec(root, segments, ".")?;
    git(&real_root, &["restore", "--staged", "--", &rel], GIT_TIMEOUT, false).await?;
    Ok(())
}

pub async fn git_commit(root: &str, message: &str) -> Result<()> {
    if message.trim().is_empty() {
        return Err(ResourceError::bad_request("提交信息不能为空"));
    }
    let real_root = resolve_root(root)?;
    git(&real_root, &["commit", "-m", message], GIT_TIMEOUT, false).await?;
    Ok(())
}

// ---------------- 进程 ----------------

/// 超时、Cancel 或连接断开导致 future 被 drop 时，强杀整个进程组。
struct ProcessGroupGuard(Option<u32>);

impl ProcessGroupGuard {
    fn disarm(&mut self) {
        self.0 = None;
    }
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.0 {
            unsafe { libc_kill(-(pid as i32)) };
        }
    }
}

#[cfg(unix)]
unsafe fn libc_kill(pgid: i32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    kill(pgid, 9);
}

pub async fn exec(cwd: &str, command: &str, args: &[String], timeout_ms: Option<u64>) -> Result<ExecOutput> {
    if command.trim().is_empty() {
        return Err(ResourceError::bad_request("command 不能为空"));
    }
    let cwd = resolve_cwd(cwd)?;
    let _permit = match timeout(Duration::from_secs(2), exec_semaphore().acquire()).await {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => return Err(ResourceError::io(500, "exec 信号量已关闭")),
        Err(_) => {
            exec_metrics().rejected_backpressure.fetch_add(1, Ordering::Relaxed);
            return Err(ResourceError::io(429, "exec 并发已满，请稍后重试"));
        }
    };
    let m = exec_metrics();
    m.started.fetch_add(1, Ordering::Relaxed);
    m.active.fetch_add(1, Ordering::Relaxed);
    struct Active;
    impl Drop for Active {
        fn drop(&mut self) {
            exec_metrics().active.fetch_sub(1, Ordering::Relaxed);
        }
    }
    let _active = Active;

    let dur = Duration::from_millis(timeout_ms.unwrap_or(30_000).min(120_000));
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
    let mut pg = ProcessGroupGuard(child.id());

    let stdout = tokio::spawn(read_all(child.stdout.take()));
    let stderr = tokio::spawn(read_all(child.stderr.take()));
    let out = tokio::time::timeout(dur, child.wait()).await;
    match out {
        Ok(res) => {
            pg.disarm();
            let status = res.map_err(|e| ResourceError::io(500, format!("执行失败：{e}")))?;
            m.succeeded.fetch_add(1, Ordering::Relaxed);
            let cap = |b: Vec<u8>| String::from_utf8_lossy(&b[..b.len().min(MAX_EXEC_OUTPUT_BYTES)]).into_owned();
            Ok(ExecOutput {
                exit_code: status.code().unwrap_or(-1),
                stdout: cap(stdout.await.unwrap_or_default()),
                stderr: cap(stderr.await.unwrap_or_default()),
                timed_out: false,
            })
        }
        Err(_) => {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                unsafe { libc_kill(-(pid as i32)) };
            }
            pg.disarm();
            let _ = child.kill().await;
            let _ = child.wait().await;
            stdout.abort();
            stderr.abort();
            m.timed_out.fetch_add(1, Ordering::Relaxed);
            Ok(ExecOutput {
                exit_code: -1,
                stdout: String::new(),
                stderr: format!("命令执行超时（{}ms）", dur.as_millis()),
                timed_out: true,
            })
        }
    }
}

async fn read_all<R: AsyncReadExt + Unpin>(pipe: Option<R>) -> Vec<u8> {
    let mut buf = Vec::new();
    if let Some(mut p) = pipe {
        let _ = p.read_to_end(&mut buf).await;
    }
    buf
}

// ---------------- 观测 ----------------

fn read_dir_matching_files(dir: &Path, suffix: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !suffix.is_empty() && !name.ends_with(suffix) {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() && meta.len() <= TEXT_LIMIT_BYTES {
                if let Ok(content) = fs::read_to_string(&path) {
                    out.push((name.to_string(), content));
                }
            }
        }
    }
    out
}

/// 目录文件监听：先推全量匹配文件，之后只推变更文件的内容。同一批写入合并成一次 delta。
pub fn open_watch_dir_files(
    root: &str,
    segments: &[String],
    suffix: &str,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<tokio::task::JoinHandle<()>> {
    let target = resolve_inside_root(root, segments)?.1;
    if !target.is_dir() {
        return Err(ResourceError::not_dir("监听目录必须是目录"));
    }
    let suffix = suffix.to_string();
    let pending = Arc::new(Mutex::new(std::collections::HashSet::<PathBuf>::new()));
    let dirty = Arc::new(tokio::sync::Notify::new());
    let mut watcher = notify::recommended_watcher({
        let (pending, dirty, suffix) = (pending.clone(), dirty.clone(), suffix.clone());
        move |res: notify::Result<notify::Event>| {
            let Ok(ev) = res else { return };
            if matches!(ev.kind, EventKind::Access(_)) {
                return;
            }
            let mut guard = pending.lock().unwrap();
            let before = guard.len();
            guard.extend(ev.paths.into_iter().filter(|p| {
                suffix.is_empty() || p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.ends_with(&suffix))
            }));
            if guard.len() != before {
                dirty.notify_one();
            }
        }
    })
    .map_err(|e| ResourceError::io(500, format!("创建文件监听失败：{e}")))?;
    watcher
        .watch(&target, RecursiveMode::NonRecursive)
        .map_err(|e| ResourceError::io(500, format!("启动文件监听失败：{e}")))?;

    let handle = tokio::spawn(async move {
        let _keep_watcher = watcher;
        let send = |delta: FileContentDelta| tx.send(StreamEvent::FileChange(delta)).is_ok();
        if !send(FileContentDelta { upserts: read_dir_matching_files(&target, &suffix), removes: Vec::new() }) {
            return;
        }
        loop {
            tokio::select! {
                _ = tx.closed() => break,
                _ = dirty.notified() => {
                    // 等一小段时间把同一批写入合并
                    tokio::time::sleep(Duration::from_millis(15)).await;
                    let paths = std::mem::take(&mut *pending.lock().unwrap());
                    if paths.is_empty() {
                        continue;
                    }
                    let delta = {
                        let mut upserts = Vec::new();
                        let mut removes = Vec::new();
                        for p in paths {
                            let Some(name) = p.file_name().and_then(|n| n.to_str()).map(str::to_string) else { continue };
                            match fs::metadata(&p) {
                                Ok(meta) if meta.is_file() && meta.len() <= TEXT_LIMIT_BYTES => {
                                    if let Ok(content) = fs::read_to_string(&p) {
                                        upserts.push((name, content));
                                    }
                                }
                                _ => removes.push(name),
                            }
                        }
                        FileContentDelta { upserts, removes }
                    };
                    if (!delta.upserts.is_empty() || !delta.removes.is_empty()) && !send(delta) {
                        break;
                    }
                }
            }
        }
    });
    Ok(handle)
}

pub fn open_watch(
    root: &str,
    segments: &[String],
    recursive: bool,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<tokio::task::JoinHandle<()>> {
    let target = resolve_inside_root(root, segments)?.1;
    fs::metadata(&target).map_err(|e| map_io_error(&e, segments))?;
    let tx_cb = tx.clone();
    let base = target.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let event = match res {
            Ok(ev) if matches!(ev.kind, EventKind::Access(_) | EventKind::Other) => return,
            Ok(ev) => StreamEvent::Watch(WatchEventDto {
                kind: match ev.kind {
                    EventKind::Create(_) => WatchEventKind::Create,
                    EventKind::Modify(_) => WatchEventKind::Modify,
                    EventKind::Remove(_) => WatchEventKind::Remove,
                    _ => WatchEventKind::Other,
                },
                paths: ev
                    .paths
                    .iter()
                    .map(|p| {
                        p.strip_prefix(&base)
                            .map(|rel| rel.to_string_lossy().into_owned())
                            .unwrap_or_else(|_| p.to_string_lossy().into_owned())
                    })
                    .collect(),
            }),
            Err(err) => StreamEvent::Error(format!("watch error: {err}")),
        };
        let _ = tx_cb.send(event);
    })
    .map_err(|e| ResourceError::io(500, format!("创建文件监听失败：{e}")))?;
    watcher
        .watch(
            &target,
            if recursive {
                RecursiveMode::Recursive
            } else {
                RecursiveMode::NonRecursive
            },
        )
        .map_err(|e| ResourceError::io(500, format!("启动文件监听失败：{e}")))?;
    Ok(tokio::spawn(async move {
        let _keep_watcher_alive = watcher;
        tx.closed().await;
    }))
}

pub fn open_pty(
    cwd: &str,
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
    let cwd = resolve_cwd(cwd)?;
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

    // 两个阻塞线程把 PTY 的数据与退出推到通道里
    let tx_read = tx.clone();
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| ResourceError::io(500, format!("获取 PTY 读取端失败：{e}")))?;
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx_read.send(StreamEvent::PtyData(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    });
    std::thread::spawn(move || {
        let code = child
            .wait()
            .ok()
            .map(|status| status.exit_code() as i32);
        let _ = tx.send(StreamEvent::PtyExit(code));
    });

    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| ResourceError::io(500, format!("获取 PTY 写入端失败：{e}")))?;
    let master = pair.master;
    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<StreamInput>();
    let handle = tokio::spawn(async move {
        while let Some(msg) = input_rx.recv().await {
            match msg {
                StreamInput::PtyWrite(data) => {
                    if writer.write_all(&data).is_err() {
                        break;
                    }
                    let _ = writer.flush();
                }
                StreamInput::PtyResize { cols, rows } => {
                    let _ = master.resize(PtySize {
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

// ---------------- 分派 ----------------

pub fn is_stream(req: &Request) -> bool {
    matches!(req, Request::WatchOpen { .. } | Request::WatchDirFiles { .. } | Request::PtyOpen { .. })
}

/// 需要异步运行时的那几类请求：git、exec、目录打包下载。
pub fn is_async(req: &Request) -> bool {
    use Request::*;
    matches!(req, Download { .. } | GitStatus { .. } | GitBranches { .. } | GitPush { .. } | GitPull { .. } | GitDiff { .. } | GitStage { .. } | GitUnstage { .. } | GitCommit { .. } | Exec { .. })
}

/// 纯同步的那部分请求：文件、目录、SQLite。都是几十微秒的系统调用，不需要异步运行时。
/// N-API 层对本机位置直接同步调用这个函数，省掉 Promise 与线程调度的固定开销。
pub fn dispatch_sync(req: Request) -> Option<Result<Response>> {
    use Request::*;
    Some(match req {
        Realize { root } => realize(&root).map(Response::Realize),
        Browse { root } => browse(&root).map(Response::Browse),
        CreateDir { root, name } => create_dir(&root, &name).map(Response::CreateDir),
        List { root, segments } => list(&root, &segments).map(Response::List),
        Read { root, segments } => read(&root, &segments).map(Response::Read),
        Write { root, segments, content, options } => write(&root, &segments, &content, &options).map(Response::Write),
        Stat { root, segments } => stat(&root, &segments).map(Response::Stat),
        Mkdir { root, segments } => mkdir(&root, &segments).map(Response::Mkdir),
        Rename { root, segments, new_name } => rename(&root, &segments, &new_name).map(Response::Rename),
        Delete { root, segments } => delete(&root, &segments).map(|_| Response::Unit),
        SqliteQuery { root, segments, sql, params } => {
            sqlite_query(&root, &segments, &sql, &params).map(Response::SqliteQuery)
        }
        _ => return None,
    })
}

/// 本机执行一条一次性请求。同步部分直接跑，异步部分（git / exec / 打包下载）才 await。
pub async fn dispatch(req: Request) -> Result<Response> {
    use Request::*;
    if !is_async(&req) && !is_stream(&req) {
        return dispatch_sync(req).unwrap_or_else(|| unreachable!());
    }
    Ok(match req {
        Download { root, segments } => Response::Download(download(&root, &segments).await?),
        GitStatus { root } => Response::GitStatus(git_status(&root).await?),
        GitBranches { root } => Response::GitBranches(git_branches(&root).await?),
        GitPush { root } => git_push(&root).await.map(|_| Response::Unit)?,
        GitPull { root } => git_pull(&root).await.map(|_| Response::Unit)?,
        GitDiff { root, segments, staged } => Response::GitDiff(git_diff(&root, &segments, staged).await?),
        GitStage { root, segments } => git_stage(&root, &segments).await.map(|_| Response::Unit)?,
        GitUnstage { root, segments } => git_unstage(&root, &segments).await.map(|_| Response::Unit)?,
        GitCommit { root, message } => git_commit(&root, &message).await.map(|_| Response::Unit)?,
        Exec { cwd, command, args, timeout_ms } => Response::Exec(exec(&cwd, &command, &args, timeout_ms).await?),
        WatchOpen { .. } | WatchDirFiles { .. } | PtyOpen { .. } => {
            return Err(ResourceError::bad_request("流式请求必须通过 open_stream 调用"))
        }
        _ => unreachable!("dispatch_sync 已处理"),
    })
}

/// 本机开一条流：事件接收端、PTY 的输入发送端、取消动作。
pub fn open_stream(req: Request) -> Result<LocalStream> {
    use Request::*;
    let (tx, rx) = mpsc::unbounded_channel();
    let (input, task) = match req {
        WatchOpen { root, segments, recursive } => (None, open_watch(&root, &segments, recursive, tx)?),
        WatchDirFiles { root, segments, suffix } => {
            (None, open_watch_dir_files(&root, &segments, &suffix, tx)?)
        }
        PtyOpen { cwd, command, args, cols, rows, env } => {
            let (input, task) = open_pty(&cwd, &command, &args, cols, rows, &env, tx)?;
            (Some(input), task)
        }
        _ => return Err(ResourceError::bad_request("不是流式请求")),
    };
    Ok(LocalStream {
        events: rx,
        input,
        cancel: Box::new(move || task.abort()),
    })
}

/// 本机一条流的全部句柄。控制端把它包成 `StreamHandle`，对端 `serve_stdio` 直接用。
pub struct LocalStream {
    pub events: mpsc::UnboundedReceiver<StreamEvent>,
    pub input: Option<mpsc::UnboundedSender<StreamInput>>,
    cancel: Box<dyn FnOnce() + Send>,
}

impl LocalStream {
    /// 包成引擎层统一的流句柄。
    pub fn into_handle(self) -> StreamHandle {
        let input = self.input.map(|tx| {
            let tx = Arc::new(Mutex::new(Some(tx)));
            Arc::new(move |i: StreamInput| {
                tx.lock()
                    .unwrap()
                    .as_ref()
                    .ok_or_else(|| ResourceError::io(500, "PTY 已关闭"))?
                    .send(i)
                    .map_err(|_| ResourceError::io(500, "PTY 已关闭"))
            }) as StreamInputSender
        });
        StreamHandle::new(self.events, input, self.cancel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[tokio::test]
    async fn exec_timeout_kills_process_group() {
        let dir = std::env::temp_dir().join(format!("ursi-exec-timeout-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pid_file = dir.join("child.pid");
        let script = format!("sleep 30 & echo $! > {}; wait", pid_file.display());
        let out = exec(dir.to_str().unwrap(), "sh", &["-c".to_string(), script], Some(150))
            .await
            .expect("exec should return timeout output");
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
    async fn exec_abort_kills_process_group() {
        let dir = std::env::temp_dir().join(format!("ursi-exec-abort-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pid_file = dir.join("child.pid");
        let script = format!("sleep 30 & echo $! > {}; wait", pid_file.display());
        let dir_str = dir.to_str().unwrap().to_string();
        let handle = tokio::spawn(async move {
            let _ = exec(&dir_str, "sh", &["-c".to_string(), script], Some(10_000)).await;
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
    async fn exec_concurrent_timeout_and_leak_regression() {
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
                (idx, exec(&dir_str, "sh", &["-c".to_string(), script], Some(120)).await)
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

    #[tokio::test]
    async fn open_pty_direct_roundtrip() {
        let dir = std::env::temp_dir().join(format!("ursi-pty-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (input, task) = open_pty(
            dir.to_str().unwrap(),
            "sh",
            &["-c".to_string(), "read line && echo GOT:$line".to_string()],
            80,
            24,
            &[],
            tx,
        )
        .unwrap();
        input.send(StreamInput::PtyWrite(b"hello-pty\n".to_vec())).unwrap();
        let (mut out, mut code) = (Vec::new(), None);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_secs(1), rx.recv()).await {
                Ok(Some(StreamEvent::PtyData(b))) => out.extend_from_slice(&b),
                Ok(Some(StreamEvent::PtyExit(c))) => {
                    code = c;
                    break;
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("GOT:hello-pty"), "unexpected pty output: {text:?}");
        assert_eq!(code, Some(0));
        task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn watch_dir_files_emits_initial_and_delta_changes() {
        let dir = std::env::temp_dir().join(format!("ursi-watch-files-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("a.json"), r#"{"v":1}"#).unwrap();
        fs::write(dir.join("ignore.txt"), "skip").unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let handle = open_watch_dir_files(dir.to_str().unwrap(), &[], ".json", tx).unwrap();
        async fn recv(rx: &mut mpsc::UnboundedReceiver<StreamEvent>) -> StreamEvent {
            tokio::time::timeout(Duration::from_secs(2), rx.recv())
                .await
                .unwrap()
                .unwrap()
        }
        match recv(&mut rx).await {
            StreamEvent::FileChange(d) => {
                assert_eq!(d.upserts, vec![("a.json".to_string(), r#"{"v":1}"#.to_string())]);
                assert!(d.removes.is_empty());
            }
            other => panic!("unexpected initial event: {other:?}"),
        }
        fs::write(dir.join("b.json"), r#"{"v":2}"#).unwrap();
        match recv(&mut rx).await {
            StreamEvent::FileChange(d) => {
                assert_eq!(d.upserts, vec![("b.json".to_string(), r#"{"v":2}"#.to_string())]);
            }
            other => panic!("unexpected upsert event: {other:?}"),
        }
        fs::remove_file(dir.join("a.json")).unwrap();
        match recv(&mut rx).await {
            StreamEvent::FileChange(d) => assert!(d.removes.contains(&"a.json".to_string())),
            other => panic!("unexpected remove event: {other:?}"),
        }
        handle.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
