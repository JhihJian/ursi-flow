use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use crate::error::EngineError;
use crate::location::{extract_card_id_from_filename, resolve_safe_repo_file};

type InProcSlot = Arc<(Mutex<bool>, Condvar)>;
static REPO_LOCKS: OnceLock<Mutex<HashMap<PathBuf, InProcSlot>>> = OnceLock::new();

pub struct InProcGuard {
    slot: InProcSlot,
}

impl Drop for InProcGuard {
    fn drop(&mut self) {
        let (lock, cvar) = &*self.slot;
        let mut held = lock.lock().unwrap();
        *held = false;
        cvar.notify_one();
    }
}

pub struct RepoLockGuard {
    _in_proc: InProcGuard,
    lock_file: PathBuf,
}

impl Drop for RepoLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.lock_file);
    }
}

pub fn acquire_in_proc_lock(repo_dir: &Path) -> InProcGuard {
    let canon = fs::canonicalize(repo_dir).unwrap_or_else(|_| repo_dir.to_path_buf());
    let map_mutex = REPO_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let slot = {
        let mut map = map_mutex.lock().unwrap();
        map.entry(canon)
            .or_insert_with(|| Arc::new((Mutex::new(false), Condvar::new())))
            .clone()
    };
    {
        let (lock, cvar) = &*slot;
        let mut held = lock.lock().unwrap();
        while *held {
            held = cvar.wait(held).unwrap();
        }
        *held = true;
    }
    InProcGuard { slot }
}

/// Acquires in-process lock plus `.git/kb.lock` cross-process exclusive lock with dead-PID cleanup and 10s timeout.
pub fn acquire_repo_lock(repo_dir: &Path) -> Result<RepoLockGuard, EngineError> {
    let in_proc = acquire_in_proc_lock(repo_dir);
    let lock_file = acquire_file_lock(repo_dir, Duration::from_secs(10))?;
    Ok(RepoLockGuard {
        _in_proc: in_proc,
        lock_file,
    })
}

pub fn acquire_file_lock(repo_dir: &Path, timeout: Duration) -> Result<PathBuf, EngineError> {
    let git_dir = repo_dir.join(".git");
    if !git_dir.is_dir() {
        return Err(EngineError::new(
            "E_NOT_INITIALIZED",
            format!("目录尚未初始化 Git 仓库: {}", repo_dir.display()),
        ));
    }
    let lock_path = git_dir.join("kb.lock");
    let start = Instant::now();
    let mut empty_seen_at: Option<Instant> = None;

    loop {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut file) => {
                let _ = write!(file, "{}", std::process::id());
                let _ = file.flush();
                return Ok(lock_path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if let Ok(content) = fs::read_to_string(&lock_path) {
                    let trimmed = content.trim();
                    if trimmed.is_empty() {
                        let first = *empty_seen_at.get_or_insert_with(Instant::now);
                        if first.elapsed() > Duration::from_millis(500) {
                            let _ = fs::remove_file(&lock_path);
                            empty_seen_at = None;
                            continue;
                        }
                    } else if let Ok(pid) = trimmed.parse::<u32>() {
                        empty_seen_at = None;
                        if !is_pid_alive(pid) {
                            let _ = fs::remove_file(&lock_path);
                            continue;
                        }
                    } else {
                        // Corrupt lock file contents: remove and retry.
                        let _ = fs::remove_file(&lock_path);
                        continue;
                    }
                }
                if start.elapsed() >= timeout {
                    return Err(EngineError::new(
                        "E_LOCK_TIMEOUT",
                        format!("等待知识库写锁超时 ({}s): {}", timeout.as_secs(), lock_path.display()),
                    ));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                return Err(EngineError::new(
                    "E_INTERNAL",
                    format!("创建写锁失败: {e}"),
                ));
            }
        }
    }
}

fn is_pid_alive(pid: u32) -> bool {
    if pid == 0 {
        return false;
    }
    #[cfg(target_os = "linux")]
    {
        if Path::new("/proc").exists() && !Path::new(&format!("/proc/{pid}")).exists() {
            return false;
        }
    }
    let res = unsafe { libc::kill(pid as libc::pid_t, 0) };
    if res == 0 {
        return true;
    }
    let err = std::io::Error::last_os_error();
    err.raw_os_error() != Some(libc::ESRCH)
}

fn git_cmd(repo_dir: &Path, args: &[&str]) -> Result<std::process::Output, EngineError> {
    Command::new("git")
        .arg("-c")
        .arg("core.quotePath=false")
        .arg("-C")
        .arg(repo_dir)
        .args(args)
        .output()
        .map_err(|e| EngineError::new("E_INTERNAL", format!("执行 git 命令失败: {e}")))
}

pub fn head_sha(repo_dir: &Path) -> Option<String> {
    if !repo_dir.join(".git").exists() {
        return None;
    }
    let out = git_cmd(repo_dir, &["rev-parse", "--verify", "HEAD"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let sha = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if sha.is_empty() {
        None
    } else {
        Some(sha)
    }
}

pub fn commit_exists(repo_dir: &Path, sha: &str) -> bool {
    if sha.is_empty() || sha.contains('\0') {
        return false;
    }
    let obj = format!("{sha}^{{commit}}");
    git_cmd(repo_dir, &["cat-file", "-e", &obj])
        .map(|o| o.status.success())
        .unwrap_or(false)
}

pub fn changed_files_between(
    repo_dir: &Path,
    base_sha: &str,
    head_sha: &str,
) -> Result<HashSet<String>, EngineError> {
    let out = git_cmd(repo_dir, &["diff", "--name-only", base_sha, head_sha])?;
    if !out.status.success() {
        return Err(EngineError::new(
            "E_STALE_BASE",
            format!(
                "无法比较基线差异 ({base_sha}..{head_sha}): {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    let text = String::from_utf8_lossy(&out.stdout);
    Ok(text
        .lines()
        .map(|l| l.trim().to_string())
        .filter(|l| !l.is_empty())
        .collect())
}

pub fn list_history_ids(repo_dir: &Path) -> Result<HashSet<String>, EngineError> {
    if head_sha(repo_dir).is_none() {
        return Ok(HashSet::new());
    }
    let out = git_cmd(repo_dir, &["log", "--all", "--name-only", "--pretty=format:"])?;
    if !out.status.success() {
        return Err(EngineError::new(
            "E_INTERNAL",
            format!(
                "扫描 Git 历史编号失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }
    let mut ids = HashSet::new();
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let name = line.trim();
        if name.is_empty() {
            continue;
        }
        // Only inspect top-level files.
        if let Some(id) = extract_card_id_from_filename(name) {
            ids.insert(id);
        }
    }
    Ok(ids)
}

pub fn init_git_repo(
    repo_dir: &Path,
    config_json: &str,
    agents_md: &str,
) -> Result<String, EngineError> {
    fs::create_dir_all(repo_dir).map_err(|e| {
        EngineError::new(
            "E_INVALID_LOCATION",
            format!("无法创建知识库目录 {}: {e}", repo_dir.display()),
        )
    })?;
    let _in_proc = acquire_in_proc_lock(repo_dir);

    if !repo_dir.join(".git").exists() {
        let out = Command::new("git")
            .arg("init")
            .arg(repo_dir)
            .output()
            .map_err(|e| EngineError::new("E_INTERNAL", format!("git init 失败: {e}")))?;
        if !out.status.success() {
            return Err(EngineError::new(
                "E_INTERNAL",
                format!(
                    "git init 失败: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
    }

    let lock_file = acquire_file_lock(repo_dir, Duration::from_secs(10))?;
    let _guard = LockPathCleanup(lock_file);

    ensure_git_identity(repo_dir)?;

    if let Some(sha) = head_sha(repo_dir) {
        // Idempotent: only ensure AGENTS.md / kb.config.json exist if missing.
        let cfg_path = resolve_safe_repo_file(repo_dir, "kb.config.json")?;
        let agents_path = resolve_safe_repo_file(repo_dir, "AGENTS.md")?;
        let mut changed = false;
        if !cfg_path.exists() {
            fs::write(&cfg_path, config_json)
                .map_err(|e| EngineError::new("E_INTERNAL", format!("写入 kb.config.json 失败: {e}")))?;
            changed = true;
        }
        if !agents_path.exists() {
            fs::write(&agents_path, agents_md)
                .map_err(|e| EngineError::new("E_INTERNAL", format!("写入 AGENTS.md 失败: {e}")))?;
            changed = true;
        }
        if !changed {
            return Ok(sha);
        }
        return git_stage_and_commit(
            repo_dir,
            &["kb.config.json", "AGENTS.md"],
            "kb: initialize missing config files",
            "system:kb-engine",
            "init",
        );
    }

    let cfg_path = resolve_safe_repo_file(repo_dir, "kb.config.json")?;
    let agents_path = resolve_safe_repo_file(repo_dir, "AGENTS.md")?;
    fs::write(&cfg_path, config_json)
        .map_err(|e| EngineError::new("E_INTERNAL", format!("写入 kb.config.json 失败: {e}")))?;
    fs::write(&agents_path, agents_md)
        .map_err(|e| EngineError::new("E_INTERNAL", format!("写入 AGENTS.md 失败: {e}")))?;

    git_stage_and_commit(
        repo_dir,
        &["kb.config.json", "AGENTS.md"],
        "kb: initialize repository",
        "system:kb-engine",
        "init",
    )
}

struct LockPathCleanup(PathBuf);
impl Drop for LockPathCleanup {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

fn ensure_git_identity(repo_dir: &Path) -> Result<(), EngineError> {
    let has_name = git_cmd(repo_dir, &["config", "user.name"])
        .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);
    if !has_name {
        let _ = git_cmd(repo_dir, &["config", "user.name", "kb-engine"]);
    }
    let has_email = git_cmd(repo_dir, &["config", "user.email"])
        .map(|o| o.status.success() && !String::from_utf8_lossy(&o.stdout).trim().is_empty())
        .unwrap_or(false);
    if !has_email {
        let _ = git_cmd(repo_dir, &["config", "user.email", "kb@ursi.local"]);
    }
    Ok(())
}

pub fn apply_and_commit_changes(
    repo_dir: &Path,
    writes: &BTreeMap<String, String>,
    deletes: &BTreeSet<String>,
    author: &str,
    rationale: &str,
    changeset_id: &str,
) -> Result<String, EngineError> {
    ensure_git_identity(repo_dir)?;

    // Save backups for rollback on failure.
    let mut backups: Vec<(PathBuf, Option<Vec<u8>>)> = Vec::new();
    let mut touched_paths: Vec<String> = Vec::new();

    for (name, content) in writes {
        let path = resolve_safe_repo_file(repo_dir, name)?;
        let prev = fs::read(&path).ok();
        backups.push((path.clone(), prev));
        if let Err(e) = fs::write(&path, content) {
            restore_backups(&backups);
            return Err(EngineError::new("E_INTERNAL", format!("写入文件 {name} 失败: {e}")));
        }
        touched_paths.push(name.clone());
    }

    for name in deletes {
        let path = resolve_safe_repo_file(repo_dir, name)?;
        if path.exists() {
            let prev = fs::read(&path).ok();
            backups.push((path.clone(), prev));
            if let Err(e) = fs::remove_file(&path) {
                restore_backups(&backups);
                return Err(EngineError::new("E_INTERNAL", format!("删除文件 {name} 失败: {e}")));
            }
            touched_paths.push(name.clone());
        }
    }

    let path_refs: Vec<&str> = touched_paths.iter().map(|s| s.as_str()).collect();
    match git_stage_and_commit(repo_dir, &path_refs, rationale, author, changeset_id) {
        Ok(sha) => Ok(sha),
        Err(e) => {
            restore_backups(&backups);
            let _ = git_cmd(repo_dir, &["reset", "HEAD", "--quiet"]);
            Err(e)
        }
    }
}

fn restore_backups(backups: &[(PathBuf, Option<Vec<u8>>)]) {
    for (path, prev) in backups.iter().rev() {
        match prev {
            Some(bytes) => {
                let _ = fs::write(path, bytes);
            }
            None => {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn git_stage_and_commit(
    repo_dir: &Path,
    paths: &[&str],
    rationale: &str,
    author: &str,
    changeset_id: &str,
) -> Result<String, EngineError> {
    if !paths.is_empty() {
        let mut add_args = vec!["add", "-A", "--"];
        add_args.extend_from_slice(paths);
        let out = git_cmd(repo_dir, &add_args)?;
        if !out.status.success() {
            return Err(EngineError::new(
                "E_INTERNAL",
                format!(
                    "git add 失败: {}",
                    String::from_utf8_lossy(&out.stderr).trim()
                ),
            ));
        }
    }

    let msg = format!(
        "{rationale}\n\nKb-Author: {author}\nKb-ChangeSet: {changeset_id}"
    );
    let out = git_cmd(repo_dir, &["commit", "--allow-empty", "-m", &msg])?;
    if !out.status.success() {
        return Err(EngineError::new(
            "E_INTERNAL",
            format!(
                "git commit 失败: {}",
                String::from_utf8_lossy(&out.stderr).trim()
            ),
        ));
    }

    head_sha(repo_dir).ok_or_else(|| EngineError::new("E_INTERNAL", "提交后无法读取 HEAD SHA"))
}
