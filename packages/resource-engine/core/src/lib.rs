pub mod error;
pub mod local;
pub mod mux;
pub mod path_guard;
pub mod protocol;
pub mod ssh;
pub mod types;

/// 包含源码构建指纹的版本标识，用于确保代码变更后 SshHub 必定重新上传远端 agent。
pub const AGENT_FINGERPRINT: &str =
    concat!(env!("CARGO_PKG_VERSION"), "+", env!("URSI_AGENT_BUILD_HASH"));

use std::path::PathBuf;
use std::sync::Arc;

use error::{ResourceError, Result};
use local::{dispatch_local, open_pty_local, open_watch_agy_sessions_local, open_watch_local};
use mux::MuxClient;
use protocol::{Request, Response};
use ssh::SshHub;
use tokio::sync::mpsc;
use types::{
    AgentHandshake, BrowseOutput, DownloadOutput, EntryDto, ExecOutput, GitBranchesDto, GitDiffDto,
    GitStatusDto, PresenceLockEntry, ReadOutput, ResourceTarget, SqlValue, SqliteQueryOutput,
    StreamEvent, StreamInput, WriteOptions, WriteOutput,
};

pub struct WatchHandle {
    pub events: mpsc::UnboundedReceiver<StreamEvent>,
    cancel_fn: Option<Box<dyn FnOnce() + Send>>,
}

impl WatchHandle {
    pub fn close(mut self) {
        if let Some(f) = self.cancel_fn.take() {
            f();
        }
    }
}

impl Drop for WatchHandle {
    fn drop(&mut self) {
        if let Some(f) = self.cancel_fn.take() {
            f();
        }
    }
}

pub struct PtyHandle {
    pub events: mpsc::UnboundedReceiver<StreamEvent>,
    write_fn: Arc<dyn Fn(StreamInput) -> Result<()> + Send + Sync>,
    cancel_fn: Option<Box<dyn FnOnce() + Send>>,
}

impl PtyHandle {
    pub fn write(&self, data: Vec<u8>) -> Result<()> {
        (self.write_fn)(StreamInput::PtyWrite(data))
    }

    pub fn resize(&self, cols: u16, rows: u16) -> Result<()> {
        (self.write_fn)(StreamInput::PtyResize { cols, rows })
    }

    pub fn close(mut self) {
        if let Some(f) = self.cancel_fn.take() {
            f();
        }
    }
}

impl Drop for PtyHandle {
    fn drop(&mut self) {
        if let Some(f) = self.cancel_fn.take() {
            f();
        }
    }
}

/// Unified performance-sensitive resource engine routing `Local` to native syscalls
/// and `Ssh` to a persistent multiplexed `ursi-agent --stdio` channel.
pub struct ResourceEngine {
    ssh: Arc<SshHub>,
}

impl ResourceEngine {
    pub fn new(agent_dir: Option<PathBuf>) -> Self {
        Self {
            ssh: Arc::new(SshHub::new(agent_dir)),
        }
    }

    pub async fn ping(&self, target: &ResourceTarget) -> Result<(u64, AgentHandshake)> {
        match target {
            ResourceTarget::Local { .. } => Ok((
                0,
                AgentHandshake {
                    version: env!("CARGO_PKG_VERSION").to_string(),
                    os: std::env::consts::OS.to_string(),
                    arch: std::env::consts::ARCH.to_string(),
                    git: true,
                },
            )),
            ResourceTarget::Ssh {
                device, ssh_args, ..
            } => self.ssh.ping(device, ssh_args).await,
        }
    }

    pub async fn shutdown(&self) {
        self.ssh.shutdown().await;
    }

    pub async fn execute(&self, target: &ResourceTarget, req: Request) -> Result<Response> {
        match target {
            ResourceTarget::Local { .. } => dispatch_local(req).await,
            ResourceTarget::Ssh {
                device, ssh_args, ..
            } => {
                let client = self.ssh.client_for(device, ssh_args).await?;
                client.call(req).await
            }
        }
    }

    pub async fn realize(&self, target: &ResourceTarget) -> Result<String> {
        match self
            .execute(
                target,
                Request::Realize {
                    root: target.root().to_string(),
                },
            )
            .await?
        {
            Response::Realize(p) => Ok(p),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn browse(&self, target: &ResourceTarget) -> Result<BrowseOutput> {
        match self
            .execute(
                target,
                Request::Browse {
                    root: target.root().to_string(),
                },
            )
            .await?
        {
            Response::Browse(b) => Ok(b),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn create_dir(&self, target: &ResourceTarget, name: String) -> Result<String> {
        match self
            .execute(
                target,
                Request::CreateDir {
                    root: target.root().to_string(),
                    name,
                },
            )
            .await?
        {
            Response::CreateDir(p) => Ok(p),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn list(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<Vec<EntryDto>> {
        match self
            .execute(
                target,
                Request::List {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::List(e) => Ok(e),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn read(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<ReadOutput> {
        match self
            .execute(
                target,
                Request::Read {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Read(r) => Ok(r),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn download(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
    ) -> Result<DownloadOutput> {
        match self
            .execute(
                target,
                Request::Download {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Download(d) => Ok(d),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn write(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        content: Vec<u8>,
        options: WriteOptions,
    ) -> Result<WriteOutput> {
        match self
            .execute(
                target,
                Request::Write {
                    root: target.root().to_string(),
                    segments,
                    content,
                    options,
                },
            )
            .await?
        {
            Response::Write(w) => Ok(w),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn stat(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<EntryDto> {
        match self
            .execute(
                target,
                Request::Stat {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Stat(s) => Ok(s),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn mkdir(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<EntryDto> {
        match self
            .execute(
                target,
                Request::Mkdir {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Mkdir(s) => Ok(s),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn rename(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        new_name: String,
    ) -> Result<EntryDto> {
        match self
            .execute(
                target,
                Request::Rename {
                    root: target.root().to_string(),
                    segments,
                    new_name,
                },
            )
            .await?
        {
            Response::Rename(s) => Ok(s),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn delete(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<()> {
        match self
            .execute(
                target,
                Request::Delete {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Unit => Ok(()),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_status(&self, target: &ResourceTarget) -> Result<GitStatusDto> {
        match self
            .execute(
                target,
                Request::GitStatus {
                    root: target.root().to_string(),
                },
            )
            .await?
        {
            Response::GitStatus(s) => Ok(s),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_branches(&self, target: &ResourceTarget) -> Result<GitBranchesDto> {
        match self
            .execute(
                target,
                Request::GitBranches {
                    root: target.root().to_string(),
                },
            )
            .await?
        {
            Response::GitBranches(b) => Ok(b),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_push(&self, target: &ResourceTarget) -> Result<()> {
        match self
            .execute(
                target,
                Request::GitPush {
                    root: target.root().to_string(),
                },
            )
            .await?
        {
            Response::Unit => Ok(()),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_pull(&self, target: &ResourceTarget) -> Result<()> {
        match self
            .execute(
                target,
                Request::GitPull {
                    root: target.root().to_string(),
                },
            )
            .await?
        {
            Response::Unit => Ok(()),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_diff(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        staged: bool,
    ) -> Result<GitDiffDto> {
        match self
            .execute(
                target,
                Request::GitDiff {
                    root: target.root().to_string(),
                    segments,
                    staged,
                },
            )
            .await?
        {
            Response::GitDiff(d) => Ok(d),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_stage(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<()> {
        match self
            .execute(
                target,
                Request::GitStage {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Unit => Ok(()),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_unstage(&self, target: &ResourceTarget, segments: Vec<String>) -> Result<()> {
        match self
            .execute(
                target,
                Request::GitUnstage {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::Unit => Ok(()),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn git_commit(&self, target: &ResourceTarget, message: String) -> Result<()> {
        match self
            .execute(
                target,
                Request::GitCommit {
                    root: target.root().to_string(),
                    message,
                },
            )
            .await?
        {
            Response::Unit => Ok(()),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn exec(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        command: String,
        args: Vec<String>,
        timeout_ms: Option<u64>,
    ) -> Result<ExecOutput> {
        match self
            .execute(
                target,
                Request::Exec {
                    root: target.root().to_string(),
                    segments,
                    command,
                    args,
                    timeout_ms,
                },
            )
            .await?
        {
            Response::Exec(e) => Ok(e),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn scan_presence_locks(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
    ) -> Result<Vec<PresenceLockEntry>> {
        match self
            .execute(
                target,
                Request::ScanPresenceLocks {
                    root: target.root().to_string(),
                    segments,
                },
            )
            .await?
        {
            Response::PresenceLocks(entries) => Ok(entries),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn sqlite_query(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        sql: String,
        params: Vec<SqlValue>,
    ) -> Result<SqliteQueryOutput> {
        match self
            .execute(
                target,
                Request::SqliteQuery {
                    root: target.root().to_string(),
                    segments,
                    sql,
                    params,
                },
            )
            .await?
        {
            Response::SqliteQuery(out) => Ok(out),
            _ => Err(ResourceError::io(500, "unexpected response variant")),
        }
    }

    pub async fn watch(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        recursive: bool,
    ) -> Result<WatchHandle> {
        match target {
            ResourceTarget::Local { root } => {
                let (ev_tx, ev_rx) = mpsc::unbounded_channel();
                let handle = open_watch_local(root, &segments, recursive, ev_tx)?;
                Ok(WatchHandle {
                    events: ev_rx,
                    cancel_fn: Some(Box::new(move || handle.abort())),
                })
            }
            ResourceTarget::Ssh {
                device,
                ssh_args,
                root,
            } => {
                let client: Arc<MuxClient> = self.ssh.client_for(device, ssh_args).await?;
                let (stream_id, ev_rx) = client
                    .open_stream(Request::WatchOpen {
                        root: root.clone(),
                        segments,
                        recursive,
                    })
                    .await?;
                Ok(WatchHandle {
                    events: ev_rx,
                    cancel_fn: Some(Box::new(move || {
                        tokio::spawn(async move {
                            client.cancel(stream_id).await;
                        });
                    })),
                })
            }
        }
    }

    pub async fn watch_agy_sessions(&self, target: &ResourceTarget) -> Result<WatchHandle> {
        match target {
            ResourceTarget::Local { root } => {
                let (ev_tx, ev_rx) = mpsc::unbounded_channel();
                let handle = open_watch_agy_sessions_local(root, ev_tx)?;
                Ok(WatchHandle {
                    events: ev_rx,
                    cancel_fn: Some(Box::new(move || handle.abort())),
                })
            }
            ResourceTarget::Ssh {
                device,
                ssh_args,
                root,
            } => {
                let client: Arc<MuxClient> = self.ssh.client_for(device, ssh_args).await?;
                let (stream_id, ev_rx) = client
                    .open_stream(Request::WatchAgySessions { root: root.clone() })
                    .await?;
                Ok(WatchHandle {
                    events: ev_rx,
                    cancel_fn: Some(Box::new(move || {
                        tokio::spawn(async move {
                            client.cancel(stream_id).await;
                        });
                    })),
                })
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn open_pty(
        &self,
        target: &ResourceTarget,
        segments: Vec<String>,
        command: String,
        args: Vec<String>,
        cols: u16,
        rows: u16,
        env: Vec<(String, String)>,
    ) -> Result<PtyHandle> {
        match target {
            ResourceTarget::Local { root } => {
                let (ev_tx, ev_rx) = mpsc::unbounded_channel();
                let (in_tx, handle) =
                    open_pty_local(root, &segments, &command, &args, cols, rows, &env, ev_tx)?;
                Ok(PtyHandle {
                    events: ev_rx,
                    write_fn: Arc::new(move |input| {
                        in_tx
                            .send(input)
                            .map_err(|_| ResourceError::io(500, "PTY 已关闭"))
                    }),
                    cancel_fn: Some(Box::new(move || handle.abort())),
                })
            }
            ResourceTarget::Ssh {
                device,
                ssh_args,
                root,
            } => {
                let client: Arc<MuxClient> = self.ssh.client_for(device, ssh_args).await?;
                let (stream_id, ev_rx) = client
                    .open_stream(Request::PtyOpen {
                        root: root.clone(),
                        segments,
                        command,
                        args,
                        cols,
                        rows,
                        env,
                    })
                    .await?;
                let client_w = Arc::clone(&client);
                let client_c = Arc::clone(&client);
                Ok(PtyHandle {
                    events: ev_rx,
                    write_fn: Arc::new(move |input| {
                        let c = Arc::clone(&client_w);
                        tokio::spawn(async move {
                            let _ = c.send_stream_input(stream_id, input).await;
                        });
                        Ok(())
                    }),
                    cancel_fn: Some(Box::new(move || {
                        tokio::spawn(async move {
                            client_c.cancel(stream_id).await;
                        });
                    })),
                })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use crate::mux::{serve_stdio, MuxClient};
    use std::process::Command;

    #[tokio::test]
    async fn mux_roundtrip_fs_git_and_exec() {
        let dir = std::env::temp_dir().join(format!("ursi-res-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        let (c_stream, s_stream) = tokio::io::duplex(256 * 1024);
        let (c_read, c_write) = tokio::io::split(c_stream);
        let (s_read, s_write) = tokio::io::split(s_stream);

        let server_task = tokio::spawn(async move {
            let _ = serve_stdio(s_read, s_write).await;
        });

        let client = MuxClient::connect(c_read, c_write).await.unwrap();
        assert_eq!(client.handshake.version, env!("CARGO_PKG_VERSION"));

        // Write + read + list via mux
        let write_resp = client
            .call(Request::Write {
                root: root.clone(),
                segments: vec!["hello.txt".to_string()],
                content: b"line1\nline2\n".to_vec(),
                options: WriteOptions::default(),
            })
            .await
            .unwrap();
        let mtime = match write_resp {
            Response::Write(w) => w.mtime,
            _ => panic!("expected write"),
        };

        // Conflict on stale mtime
        let conflict = client
            .call(Request::Write {
                root: root.clone(),
                segments: vec!["hello.txt".to_string()],
                content: b"x".to_vec(),
                options: WriteOptions {
                    expect_mtime: Some(mtime - 1.0),
                    overwrite: false,
                },
            })
            .await
            .unwrap_err();
        assert_eq!(conflict.code, ErrorCode::Conflict);

        // Read back
        let read_resp = client
            .call(Request::Read {
                root: root.clone(),
                segments: vec!["hello.txt".to_string()],
            })
            .await
            .unwrap();
        match read_resp {
            Response::Read(r) => assert_eq!(r.content, "line1\nline2\n"),
            _ => panic!("expected read"),
        }

        // Init git repo and query status + branches + diff via mux
        assert!(Command::new("git")
            .args(["init", "-b", "main", "."])
            .current_dir(&root)
            .status()
            .unwrap()
            .success());
        Command::new("git")
            .args(["config", "user.email", "t@example.com"])
            .current_dir(&root)
            .status()
            .unwrap();
        Command::new("git")
            .args(["config", "user.name", "t"])
            .current_dir(&root)
            .status()
            .unwrap();

        let status = match client
            .call(Request::GitStatus { root: root.clone() })
            .await
            .unwrap()
        {
            Response::GitStatus(s) => s,
            _ => panic!("expected git status"),
        };
        assert!(status.is_repo);
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.changes.len(), 1);
        assert_eq!(status.changes[0].path, vec!["hello.txt"]);

        // Stage + commit via mux
        client
            .call(Request::GitStage {
                root: root.clone(),
                segments: vec!["hello.txt".to_string()],
            })
            .await
            .unwrap();
        client
            .call(Request::GitCommit {
                root: root.clone(),
                message: "init".to_string(),
            })
            .await
            .unwrap();

        let branches = match client
            .call(Request::GitBranches { root: root.clone() })
            .await
            .unwrap()
        {
            Response::GitBranches(b) => b,
            _ => panic!("expected branches"),
        };
        assert!(branches.is_repo);
        assert_eq!(branches.locals.len(), 1);
        assert_eq!(branches.locals[0].name, "main");

        // Exec via mux
        let exec_out = match client
            .call(Request::Exec {
                root: root.clone(),
                segments: vec![],
                command: "echo".to_string(),
                args: vec!["ok".to_string()],
                timeout_ms: Some(5000),
            })
            .await
            .unwrap()
        {
            Response::Exec(e) => e,
            _ => panic!("expected exec"),
        };
        assert_eq!(exec_out.exit_code, 0);
        assert_eq!(exec_out.stdout.trim(), "ok");

        drop(client);
        let _ = server_task.await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mux_roundtrip_sqlite_watch_and_pty() {
        let dir = std::env::temp_dir().join(format!("ursi-res-stream-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();

        // Create a SQLite database in temp dir
        let db_path = dir.join("test.db");
        {
            let conn = rusqlite::Connection::open(&db_path).unwrap();
            conn.execute(
                "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
                [],
            )
            .unwrap();
            conn.execute("INSERT INTO items (id, name) VALUES (1, 'alpha')", [])
                .unwrap();
        }

        let (c_stream, s_stream) = tokio::io::duplex(256 * 1024);
        let (c_read, c_write) = tokio::io::split(c_stream);
        let (s_read, s_write) = tokio::io::split(s_stream);

        let server_task = tokio::spawn(async move {
            let _ = serve_stdio(s_read, s_write).await;
        });

        let client = MuxClient::connect(c_read, c_write).await.unwrap();

        // 1. SqliteQuery via mux
        let sql_res = match client
            .call(Request::SqliteQuery {
                root: root.clone(),
                segments: vec!["test.db".to_string()],
                sql: "SELECT id, name FROM items WHERE id = ?1".to_string(),
                params: vec![SqlValue::Int(1)],
            })
            .await
            .unwrap()
        {
            Response::SqliteQuery(q) => q,
            _ => panic!("expected sqlite query"),
        };
        assert_eq!(sql_res.columns, vec!["id", "name"]);
        assert_eq!(sql_res.rows.len(), 1);
        assert_eq!(sql_res.rows[0][0], SqlValue::Int(1));
        assert_eq!(sql_res.rows[0][1], SqlValue::Text("alpha".to_string()));

        // Read-only enforcement: write statement should fail
        let write_err = client
            .call(Request::SqliteQuery {
                root: root.clone(),
                segments: vec!["test.db".to_string()],
                sql: "INSERT INTO items (id, name) VALUES (2, 'beta')".to_string(),
                params: vec![],
            })
            .await;
        assert!(write_err.is_err());

        // 2. Watch via mux
        let (watch_id, mut watch_rx) = client
            .open_stream(Request::WatchOpen {
                root: root.clone(),
                segments: vec![],
                recursive: false,
            })
            .await
            .unwrap();

        std::fs::write(dir.join("watched.txt"), b"hi").unwrap();
        let watch_ev = tokio::time::timeout(std::time::Duration::from_secs(3), watch_rx.recv())
            .await
            .expect("watch event timeout")
            .expect("watch channel closed");
        assert!(matches!(watch_ev, StreamEvent::Watch(_)));
        client.cancel(watch_id).await;

        // 3. PTY via mux
        let (pty_id, mut pty_rx) = client
            .open_stream(Request::PtyOpen {
                root: root.clone(),
                segments: vec![],
                command: "sh".to_string(),
                args: vec!["-c".to_string(), "read line && echo GOT:$line".to_string()],
                cols: 80,
                rows: 24,
                env: vec![],
            })
            .await
            .unwrap();
        client
            .send_stream_input(pty_id, StreamInput::PtyWrite(b"hello-pty\n".to_vec()))
            .await
            .unwrap();

        let mut output = Vec::new();
        let mut exit_code = None;
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(std::time::Duration::from_secs(1), pty_rx.recv()).await {
                Ok(Some(StreamEvent::PtyData(bytes))) => output.extend_from_slice(&bytes),
                Ok(Some(StreamEvent::PtyExit(code))) => {
                    exit_code = code;
                    break;
                }
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        let text = String::from_utf8_lossy(&output);
        assert!(text.contains("GOT:hello-pty"), "unexpected pty output: {text}");
        assert_eq!(exit_code, Some(0));

        drop(client);
        let _ = server_task.await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
