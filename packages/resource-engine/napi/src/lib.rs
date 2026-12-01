use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use ursi_resource_core::error::ResourceError;
use ursi_resource_core::types::{
    EntryType, GitBranchNodeDto, GitBranchNodeKind, GitChangeKind, ResourceTarget, SqlValue,
    StreamEvent, WatchEventKind, WriteOptions,
};
use ursi_resource_core::{PtyHandle, ResourceEngine, WatchHandle};

fn to_napi_err(err: ResourceError) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("URSI_RES_ERR:{}:{}:{}", err.code.as_str(), err.status, err.message),
    )
}

#[napi(object)]
pub struct JsTarget {
    /// "local" | "ssh"
    pub kind: String,
    pub root: String,
    pub device: Option<String>,
    pub ssh_args: Option<Vec<String>>,
}

impl TryFrom<JsTarget> for ResourceTarget {
    type Error = Error;

    fn try_from(value: JsTarget) -> Result<Self> {
        match value.kind.as_str() {
            "local" => Ok(ResourceTarget::Local { root: value.root }),
            "ssh" => {
                let device = value
                    .device
                    .filter(|d| !d.is_empty())
                    .ok_or_else(|| Error::new(Status::InvalidArg, "ssh target requires device"))?;
                Ok(ResourceTarget::Ssh {
                    device,
                    ssh_args: value.ssh_args.unwrap_or_default(),
                    root: value.root,
                })
            }
            other => Err(Error::new(
                Status::InvalidArg,
                format!("unknown target kind: {other}"),
            )),
        }
    }
}

#[napi(object)]
pub struct JsEntry {
    pub name: String,
    pub r#type: String,
    pub size: f64,
    pub mtime: f64,
}

#[napi(object)]
pub struct JsBrowseResult {
    pub real_path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<String>,
}

#[napi(object)]
pub struct JsReadResult {
    pub content: String,
    pub mtime: f64,
    pub size: f64,
}

#[napi(object)]
pub struct JsDownloadResult {
    pub filename: String,
    pub mime: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct JsWriteOptions {
    pub expect_mtime: Option<f64>,
    pub overwrite: Option<bool>,
}

#[napi(object)]
pub struct JsWriteResult {
    pub mtime: f64,
}

#[napi(object)]
pub struct JsGitChange {
    pub path: Vec<String>,
    pub index: String,
    pub worktree: String,
    pub kind: String,
}

#[napi(object)]
pub struct JsGitStatus {
    pub is_repo: bool,
    pub root: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub latest_commit_title: Option<String>,
    pub changes: Vec<JsGitChange>,
    pub additions: u32,
    pub deletions: u32,
}

#[napi(object)]
pub struct JsGitBranchNode {
    pub name: String,
    pub kind: String,
    pub hash: Option<String>,
    pub current: Option<bool>,
    pub upstream: Option<String>,
    pub children: Option<Vec<JsGitBranchNode>>,
}

#[napi(object)]
pub struct JsGitBranches {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub locals: Vec<JsGitBranchNode>,
    pub remotes: Vec<JsGitBranchNode>,
}

#[napi(object)]
pub struct JsGitDiff {
    pub supported: bool,
    pub status: String,
    pub patch: String,
}

#[napi(object)]
pub struct JsExecResult {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[napi(object)]
pub struct JsPresenceLockEntry {
    pub conversation_id: String,
    pub pid: u32,
    pub tmux_pane: Option<String>,
    pub cwd: Option<String>,
}

#[napi(object)]
pub struct JsPingResult {
    pub rtt_ms: u32,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub git: bool,
}

fn map_entry(e: ursi_resource_core::types::EntryDto) -> JsEntry {
    JsEntry {
        name: e.name,
        r#type: match e.entry_type {
            EntryType::Dir => "dir".to_string(),
            EntryType::File => "file".to_string(),
        },
        size: e.size as f64,
        mtime: e.mtime,
    }
}

fn map_branch_node(n: GitBranchNodeDto) -> JsGitBranchNode {
    JsGitBranchNode {
        name: n.name,
        kind: match n.kind {
            GitBranchNodeKind::Dir => "dir".to_string(),
            GitBranchNodeKind::Branch => "branch".to_string(),
        },
        hash: n.hash,
        current: n.current,
        upstream: n.upstream,
        children: n
            .children
            .map(|list| list.into_iter().map(map_branch_node).collect()),
    }
}

#[napi]
pub struct NativeResourceEngine {
    inner: Arc<ResourceEngine>,
}

#[napi]
impl NativeResourceEngine {
    #[napi(constructor)]
    pub fn new(agent_dir: Option<String>) -> Self {
        Self {
            inner: Arc::new(ResourceEngine::new(agent_dir.map(PathBuf::from))),
        }
    }

    #[napi]
    pub async fn realize(&self, target: JsTarget) -> Result<String> {
        let t = ResourceTarget::try_from(target)?;
        self.inner.realize(&t).await.map_err(to_napi_err)
    }

    #[napi]
    pub async fn browse(&self, target: JsTarget) -> Result<JsBrowseResult> {
        let t = ResourceTarget::try_from(target)?;
        let res = self.inner.browse(&t).await.map_err(to_napi_err)?;
        Ok(JsBrowseResult {
            real_path: res.real_path,
            parent_path: res.parent_path,
            entries: res.entries,
        })
    }

    #[napi]
    pub async fn create_dir(&self, target: JsTarget, name: String) -> Result<String> {
        let t = ResourceTarget::try_from(target)?;
        self.inner.create_dir(&t, name).await.map_err(to_napi_err)
    }

    #[napi]
    pub async fn list(&self, target: JsTarget, segments: Vec<String>) -> Result<Vec<JsEntry>> {
        let t = ResourceTarget::try_from(target)?;
        let entries = self.inner.list(&t, segments).await.map_err(to_napi_err)?;
        Ok(entries.into_iter().map(map_entry).collect())
    }

    #[napi]
    pub async fn read(&self, target: JsTarget, segments: Vec<String>) -> Result<JsReadResult> {
        let t = ResourceTarget::try_from(target)?;
        let res = self.inner.read(&t, segments).await.map_err(to_napi_err)?;
        Ok(JsReadResult {
            content: res.content,
            mtime: res.mtime,
            size: res.size as f64,
        })
    }

    #[napi]
    pub async fn download(
        &self,
        target: JsTarget,
        segments: Vec<String>,
    ) -> Result<JsDownloadResult> {
        let t = ResourceTarget::try_from(target)?;
        let res = self
            .inner
            .download(&t, segments)
            .await
            .map_err(to_napi_err)?;
        Ok(JsDownloadResult {
            filename: res.filename,
            mime: res.mime,
            data: Buffer::from(res.data),
        })
    }

    #[napi]
    pub async fn write(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        content: Buffer,
        options: Option<JsWriteOptions>,
    ) -> Result<JsWriteResult> {
        let t = ResourceTarget::try_from(target)?;
        let opts = WriteOptions {
            expect_mtime: options.as_ref().and_then(|o| o.expect_mtime),
            overwrite: options.as_ref().and_then(|o| o.overwrite).unwrap_or(false),
        };
        let res = self
            .inner
            .write(&t, segments, content.to_vec(), opts)
            .await
            .map_err(to_napi_err)?;
        Ok(JsWriteResult { mtime: res.mtime })
    }

    #[napi]
    pub async fn stat(&self, target: JsTarget, segments: Vec<String>) -> Result<JsEntry> {
        let t = ResourceTarget::try_from(target)?;
        let res = self.inner.stat(&t, segments).await.map_err(to_napi_err)?;
        Ok(map_entry(res))
    }

    #[napi]
    pub async fn mkdir(&self, target: JsTarget, segments: Vec<String>) -> Result<JsEntry> {
        let t = ResourceTarget::try_from(target)?;
        let res = self.inner.mkdir(&t, segments).await.map_err(to_napi_err)?;
        Ok(map_entry(res))
    }

    #[napi]
    pub async fn rename(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        new_name: String,
    ) -> Result<JsEntry> {
        let t = ResourceTarget::try_from(target)?;
        let res = self
            .inner
            .rename(&t, segments, new_name)
            .await
            .map_err(to_napi_err)?;
        Ok(map_entry(res))
    }

    #[napi]
    pub async fn delete(&self, target: JsTarget, segments: Vec<String>) -> Result<()> {
        let t = ResourceTarget::try_from(target)?;
        self.inner.delete(&t, segments).await.map_err(to_napi_err)
    }

    #[napi]
    pub async fn git_status(&self, target: JsTarget) -> Result<JsGitStatus> {
        let t = ResourceTarget::try_from(target)?;
        let s = self.inner.git_status(&t).await.map_err(to_napi_err)?;
        Ok(JsGitStatus {
            is_repo: s.is_repo,
            root: s.root,
            branch: s.branch,
            upstream: s.upstream,
            ahead: s.ahead,
            behind: s.behind,
            latest_commit_title: s.latest_commit_title,
            changes: s
                .changes
                .into_iter()
                .map(|c| JsGitChange {
                    path: c.path,
                    index: c.index,
                    worktree: c.worktree,
                    kind: match c.kind {
                        GitChangeKind::Dir => "dir".to_string(),
                        GitChangeKind::File => "file".to_string(),
                    },
                })
                .collect(),
            additions: s.additions,
            deletions: s.deletions,
        })
    }

    #[napi]
    pub async fn git_branches(&self, target: JsTarget) -> Result<JsGitBranches> {
        let t = ResourceTarget::try_from(target)?;
        let b = self.inner.git_branches(&t).await.map_err(to_napi_err)?;
        Ok(JsGitBranches {
            is_repo: b.is_repo,
            branch: b.branch,
            locals: b.locals.into_iter().map(map_branch_node).collect(),
            remotes: b.remotes.into_iter().map(map_branch_node).collect(),
        })
    }

    #[napi]
    pub async fn git_push(&self, target: JsTarget) -> Result<()> {
        let t = ResourceTarget::try_from(target)?;
        self.inner.git_push(&t).await.map_err(to_napi_err)
    }

    #[napi]
    pub async fn git_pull(&self, target: JsTarget) -> Result<()> {
        let t = ResourceTarget::try_from(target)?;
        self.inner.git_pull(&t).await.map_err(to_napi_err)
    }

    #[napi]
    pub async fn git_diff(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        staged: bool,
    ) -> Result<JsGitDiff> {
        let t = ResourceTarget::try_from(target)?;
        let d = self
            .inner
            .git_diff(&t, segments, staged)
            .await
            .map_err(to_napi_err)?;
        Ok(JsGitDiff {
            supported: d.supported,
            status: d.status,
            patch: d.patch,
        })
    }

    #[napi]
    pub async fn git_stage(&self, target: JsTarget, segments: Vec<String>) -> Result<()> {
        let t = ResourceTarget::try_from(target)?;
        self.inner
            .git_stage(&t, segments)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn git_unstage(&self, target: JsTarget, segments: Vec<String>) -> Result<()> {
        let t = ResourceTarget::try_from(target)?;
        self.inner
            .git_unstage(&t, segments)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn git_commit(&self, target: JsTarget, message: String) -> Result<()> {
        let t = ResourceTarget::try_from(target)?;
        self.inner
            .git_commit(&t, message)
            .await
            .map_err(to_napi_err)
    }

    #[napi]
    pub async fn exec(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        command: String,
        args: Vec<String>,
        timeout_ms: Option<u32>,
    ) -> Result<JsExecResult> {
        let t = ResourceTarget::try_from(target)?;
        let res = self
            .inner
            .exec(&t, segments, command, args, timeout_ms.map(|v| v as u64))
            .await
            .map_err(to_napi_err)?;
        Ok(JsExecResult {
            exit_code: res.exit_code,
            stdout: res.stdout,
            stderr: res.stderr,
            timed_out: res.timed_out,
        })
    }

    #[napi]
    pub async fn scan_presence_locks(
        &self,
        target: JsTarget,
        segments: Vec<String>,
    ) -> Result<Vec<JsPresenceLockEntry>> {
        let t = ResourceTarget::try_from(target)?;
        let entries = self
            .inner
            .scan_presence_locks(&t, segments)
            .await
            .map_err(to_napi_err)?;
        Ok(entries
            .into_iter()
            .map(|e| JsPresenceLockEntry {
                conversation_id: e.conversation_id,
                pid: e.pid,
                tmux_pane: e.tmux_pane,
                cwd: e.cwd,
            })
            .collect())
    }

    #[napi]
    pub async fn sqlite_query(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        sql: String,
        params_json: Option<String>,
    ) -> Result<String> {
        let t = ResourceTarget::try_from(target)?;
        let params: Vec<SqlValue> = match params_json {
            Some(raw) if !raw.trim().is_empty() => serde_json::from_str(&raw)
                .map_err(|e| Error::new(Status::InvalidArg, format!("invalid params json: {e}")))?,
            _ => Vec::new(),
        };
        let out = self
            .inner
            .sqlite_query(&t, segments, sql, params)
            .await
            .map_err(to_napi_err)?;
        serde_json::to_string(&out).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
    }

    #[napi]
    pub async fn watch(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        recursive: bool,
        on_event: ThreadsafeFunction<JsWatchEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsWatchHandle> {
        let t = ResourceTarget::try_from(target)?;
        let mut handle = self
            .inner
            .watch(&t, segments, recursive)
            .await
            .map_err(to_napi_err)?;
        let mut rx = std::mem::replace(
            &mut handle.events,
            tokio::sync::mpsc::unbounded_channel().1,
        );
        let pump = tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                let js_ev = match ev {
                    StreamEvent::Watch(w) => JsWatchEvent {
                        kind: match w.kind {
                            WatchEventKind::Create => "create".to_string(),
                            WatchEventKind::Modify => "modify".to_string(),
                            WatchEventKind::Remove => "remove".to_string(),
                            WatchEventKind::Other => "other".to_string(),
                        },
                        paths: w.paths,
                        error: None,
                    },
                    StreamEvent::Error(msg) => JsWatchEvent {
                        kind: "error".to_string(),
                        paths: Vec::new(),
                        error: Some(msg),
                    },
                    _ => continue,
                };
                on_event.call(js_ev, ThreadsafeFunctionCallMode::NonBlocking);
            }
        });
        Ok(JsWatchHandle {
            inner: Arc::new(Mutex::new(Some((handle, pump)))),
        })
    }

    #[napi]
    pub async fn watch_agy_sessions(
        &self,
        target: JsTarget,
        on_snapshot: ThreadsafeFunction<String, ErrorStrategy::Fatal>,
    ) -> Result<JsWatchHandle> {
        let t = ResourceTarget::try_from(target)?;
        let mut handle = self
            .inner
            .watch_agy_sessions(&t)
            .await
            .map_err(to_napi_err)?;
        let mut rx = std::mem::replace(
            &mut handle.events,
            tokio::sync::mpsc::unbounded_channel().1,
        );
        let pump = tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                if let StreamEvent::AgySnapshot(json) = ev {
                    on_snapshot.call(json, ThreadsafeFunctionCallMode::NonBlocking);
                }
            }
        });
        Ok(JsWatchHandle {
            inner: Arc::new(Mutex::new(Some((handle, pump)))),
        })
    }

    #[napi]
    pub async fn open_pty(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        options: JsPtyOptions,
        on_event: ThreadsafeFunction<JsPtyEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsPtyHandle> {
        let t = ResourceTarget::try_from(target)?;
        let env = options
            .env
            .unwrap_or_default()
            .into_iter()
            .map(|e| (e.key, e.value))
            .collect();
        let mut handle = self
            .inner
            .open_pty(
                &t,
                segments,
                options.command,
                options.args.unwrap_or_default(),
                options.cols.clamp(2, u16::MAX as u32) as u16,
                options.rows.clamp(2, u16::MAX as u32) as u16,
                env,
            )
            .await
            .map_err(to_napi_err)?;
        let mut rx = std::mem::replace(
            &mut handle.events,
            tokio::sync::mpsc::unbounded_channel().1,
        );
        let pump = tokio::spawn(async move {
            while let Some(ev) = rx.recv().await {
                let is_exit = matches!(ev, StreamEvent::PtyExit(_));
                let js_ev = match ev {
                    StreamEvent::PtyData(data) => JsPtyEvent {
                        kind: "data".to_string(),
                        data: Some(Buffer::from(data)),
                        exit_code: None,
                        error: None,
                    },
                    StreamEvent::PtyExit(code) => JsPtyEvent {
                        kind: "exit".to_string(),
                        data: None,
                        exit_code: code,
                        error: None,
                    },
                    StreamEvent::Error(msg) => JsPtyEvent {
                        kind: "error".to_string(),
                        data: None,
                        exit_code: None,
                        error: Some(msg),
                    },
                    _ => continue,
                };
                on_event.call(js_ev, ThreadsafeFunctionCallMode::NonBlocking);
                if is_exit {
                    break;
                }
            }
        });
        Ok(JsPtyHandle {
            inner: Arc::new(Mutex::new(Some((handle, pump)))),
        })
    }

    #[napi]
    pub async fn ping(&self, target: JsTarget) -> Result<JsPingResult> {
        let t = ResourceTarget::try_from(target)?;
        let (rtt_ms, hs) = self.inner.ping(&t).await.map_err(to_napi_err)?;
        Ok(JsPingResult {
            rtt_ms: rtt_ms.min(u32::MAX as u64) as u32,
            version: hs.version,
            os: hs.os,
            arch: hs.arch,
            git: hs.git,
        })
    }

    #[napi]
    pub async fn shutdown(&self) -> Result<()> {
        self.inner.shutdown().await;
        Ok(())
    }
}

#[napi(object)]
pub struct JsWatchEvent {
    pub kind: String,
    pub paths: Vec<String>,
    pub error: Option<String>,
}

#[napi]
pub struct JsWatchHandle {
    inner: Arc<Mutex<Option<(WatchHandle, tokio::task::JoinHandle<()>)>>>,
}

#[napi]
impl JsWatchHandle {
    #[napi]
    pub fn close(&self) {
        if let Some((handle, pump)) = self.inner.lock().unwrap().take() {
            pump.abort();
            handle.close();
        }
    }
}

#[napi(object)]
pub struct JsPtyEnvVar {
    pub key: String,
    pub value: String,
}

#[napi(object)]
pub struct JsPtyOptions {
    pub command: String,
    pub args: Option<Vec<String>>,
    pub cols: u32,
    pub rows: u32,
    pub env: Option<Vec<JsPtyEnvVar>>,
}

#[napi(object)]
pub struct JsPtyEvent {
    pub kind: String,
    pub data: Option<Buffer>,
    pub exit_code: Option<i32>,
    pub error: Option<String>,
}

#[napi]
pub struct JsPtyHandle {
    inner: Arc<Mutex<Option<(PtyHandle, tokio::task::JoinHandle<()>)>>>,
}

#[napi]
impl JsPtyHandle {
    #[napi]
    pub fn write(&self, data: Buffer) -> Result<()> {
        let guard = self.inner.lock().unwrap();
        let Some((handle, _)) = guard.as_ref() else {
            return Err(Error::new(Status::GenericFailure, "PTY handle closed"));
        };
        handle.write(data.to_vec()).map_err(to_napi_err)
    }

    #[napi]
    pub fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        let guard = self.inner.lock().unwrap();
        let Some((handle, _)) = guard.as_ref() else {
            return Err(Error::new(Status::GenericFailure, "PTY handle closed"));
        };
        handle
            .resize(
                cols.clamp(2, u16::MAX as u32) as u16,
                rows.clamp(2, u16::MAX as u32) as u16,
            )
            .map_err(to_napi_err)
    }

    #[napi]
    pub fn close(&self) {
        if let Some((handle, pump)) = self.inner.lock().unwrap().take() {
            pump.abort();
            handle.close();
        }
    }
}
