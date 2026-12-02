//! 统一资源引擎：`Local` 直接走本机系统调用，`Ssh` 走到对端 `ursi-agent` 的多路复用通道。
//! 两条路径共用同一套 `Request` / `Response`，所以每个能力只在本机实现一次。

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
use protocol::Request;
use ssh::SshHub;
use types::{AgentHandshake, ResourceTarget, StreamHandle};

pub struct ResourceEngine {
    ssh: Arc<SshHub>,
}

impl ResourceEngine {
    pub fn new(agent_dir: Option<PathBuf>) -> Self {
        Self {
            ssh: Arc::new(SshHub::new(agent_dir)),
        }
    }

    /// 本机同步执行。只接受本机位置，且请求必须是纯同步的那一类（见 `local::dispatch_sync`）。
    pub fn dispatch_sync(&self, target: &ResourceTarget, req: Request) -> Result<protocol::Response> {
        if target.is_ssh() {
            return Err(unexpected());
        }
        local::dispatch_sync(req).unwrap_or_else(|| Err(unexpected()))
    }

    /// 一次请求 / 响应：本机直接执行，远程走该设备的复用通道。
    pub async fn dispatch(&self, target: &ResourceTarget, req: Request) -> Result<protocol::Response> {
        match self.endpoint(target).await? {
            Endpoint::Local => local::dispatch(req).await,
            Endpoint::Ssh(client) => client.call(req).await,
        }
    }

    /// 一条流：返回事件接收端与写回端，关闭时发 `Cancel`。
    pub async fn stream(&self, target: &ResourceTarget, req: Request) -> Result<StreamHandle> {
        match self.endpoint(target).await? {
            Endpoint::Local => Ok(local::open_stream(req)?.into_handle()),
            Endpoint::Ssh(client) => {
                let (id, events) = client.open_stream(req).await?;
                let write_client = Arc::clone(&client);
                Ok(StreamHandle::new(
                    events,
                    Some(Arc::new(move |input| {
                        let c = Arc::clone(&write_client);
                        tokio::spawn(async move {
                            let _ = c.send_stream_input(id, input).await;
                        });
                        Ok(())
                    })),
                    Box::new(move || {
                        tokio::spawn(async move {
                            client.cancel(id).await;
                        });
                    }),
                ))
            }
        }
    }

    /// 探测一台已登记设备：握手往返时延与对端 `ursi-agent` 的能力清单。
    pub async fn ping(&self, device: &str, ssh_args: &[String]) -> Result<(u64, AgentHandshake)> {
        self.ssh.ping(device, ssh_args).await
    }

    pub async fn shutdown(&self) {
        self.ssh.shutdown().await;
    }

    async fn endpoint(&self, target: &ResourceTarget) -> Result<Endpoint> {
        match &target.device {
            None => Ok(Endpoint::Local),
            Some(device) => Ok(Endpoint::Ssh(
                self.ssh.client_for(device, &target.ssh_args).await?,
            )),
        }
    }
}

fn unexpected() -> ResourceError {
    ResourceError::io(500, "unexpected response variant")
}

enum Endpoint {
    Local,
    Ssh(Arc<mux::MuxClient>),
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::ErrorCode;
    use crate::mux::{serve_stdio, MuxClient};
    use crate::types::{SqlValue, StreamEvent, WriteOptions};
    use std::process::Command;

    async fn serve_local() -> (Arc<MuxClient>, tokio::task::JoinHandle<std::io::Result<()>>) {
        let (c, s) = tokio::io::duplex(256 * 1024);
        let (cr, cw) = tokio::io::split(c);
        let (sr, sw) = tokio::io::split(s);
        let server = tokio::spawn(async move { serve_stdio(sr, sw).await });
        (MuxClient::connect(cr, cw).await.unwrap(), server)
    }

    #[tokio::test]
    async fn mux_roundtrip_fs_git_and_exec() {
        let dir = std::env::temp_dir().join(format!("ursi-res-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        let (client, server) = serve_local().await;
        assert_eq!(client.handshake.version, env!("CARGO_PKG_VERSION"));

        let mtime = match client
            .call(Request::Write {
                root: root.clone(),
                segments: vec!["hello.txt".into()],
                content: b"line1\nline2\n".to_vec(),
                options: WriteOptions::default(),
            })
            .await
            .unwrap()
        {
            protocol::Response::Write(w) => w.mtime,
            _ => panic!("expected write"),
        };
        // mtime 过期时拒绝覆盖
        let conflict = client
            .call(Request::Write {
                root: root.clone(),
                segments: vec!["hello.txt".into()],
                content: b"x".to_vec(),
                options: WriteOptions {
                    expect_mtime: Some(mtime - 1.0),
                    overwrite: false,
                },
            })
            .await
            .unwrap_err();
        assert_eq!(conflict.code, ErrorCode::Conflict);
        match client
            .call(Request::Read {
                root: root.clone(),
                segments: vec!["hello.txt".into()],
            })
            .await
            .unwrap()
        {
            protocol::Response::Read(r) => assert_eq!(r.content, "line1\nline2\n"),
            _ => panic!("expected read"),
        }

        for args in [
            &["init", "-b", "main", "."][..],
            &["config", "user.email", "t@example.com"][..],
            &["config", "user.name", "t"][..],
        ] {
            assert!(Command::new("git").args(args).current_dir(&root).status().unwrap().success());
        }
        let status = match client.call(Request::GitStatus { root: root.clone() }).await.unwrap() {
            protocol::Response::GitStatus(s) => s,
            _ => panic!("expected git status"),
        };
        assert!(status.is_repo);
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!(status.changes.len(), 1);
        assert_eq!(status.changes[0].path, vec!["hello.txt"]);
        for req in [
            Request::GitStage {
                root: root.clone(),
                segments: vec!["hello.txt".into()],
            },
            Request::GitCommit {
                root: root.clone(),
                message: "init".into(),
            },
        ] {
            client.call(req).await.unwrap();
        }
        let branches = match client.call(Request::GitBranches { root: root.clone() }).await.unwrap() {
            protocol::Response::GitBranches(b) => b,
            _ => panic!("expected branches"),
        };
        assert!(branches.is_repo);
        assert_eq!(branches.locals.len(), 1);
        assert_eq!(branches.locals[0].name, "main");

        let exec_out = match client
            .call(Request::Exec {
                cwd: root.clone(),
                command: "echo".into(),
                args: vec!["ok".into()],
                timeout_ms: Some(5000),
            })
            .await
            .unwrap()
        {
            protocol::Response::Exec(e) => e,
            _ => panic!("expected exec"),
        };
        assert_eq!(exec_out.exit_code, 0);
        assert_eq!(exec_out.stdout.trim(), "ok");
        drop(client);
        let _ = server.await;
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn mux_roundtrip_sqlite_watch_and_pty() {
        let dir = std::env::temp_dir().join(format!("ursi-res-stream-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let root = std::fs::canonicalize(&dir).unwrap().to_string_lossy().into_owned();
        {
            let conn = rusqlite::Connection::open(dir.join("test.db")).unwrap();
            conn.execute("CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)", []).unwrap();
            conn.execute("INSERT INTO items (id, name) VALUES (1, 'alpha')", []).unwrap();
        }
        let (client, server) = serve_local().await;

        let sql = |sql: &str, params: Vec<SqlValue>| Request::SqliteQuery {
            root: root.clone(),
            segments: vec!["test.db".into()],
            sql: sql.to_string(),
            params,
        };
        let q = match client.call(sql("SELECT id, name FROM items WHERE id = ?1", vec![SqlValue::Int(1)])).await.unwrap() {
            protocol::Response::SqliteQuery(q) => q,
            _ => panic!("expected sqlite query"),
        };
        assert_eq!(q.columns, vec!["id", "name"]);
        assert_eq!(q.rows, vec![vec![SqlValue::Int(1), SqlValue::Text("alpha".into())]]);
        // 只读：写语句必须失败
        assert!(client.call(sql("INSERT INTO items (id, name) VALUES (2, 'beta')", vec![])).await.is_err());

        let (watch_id, mut watch_rx) = client
            .open_stream(Request::WatchOpen {
                root: root.clone(),
                segments: vec![],
                recursive: false,
            })
            .await
            .unwrap();
        std::fs::write(dir.join("watched.txt"), b"hi").unwrap();
        let ev = tokio::time::timeout(std::time::Duration::from_secs(3), watch_rx.recv())
            .await
            .expect("watch event timeout")
            .expect("watch channel closed");
        assert!(matches!(ev, StreamEvent::Watch(_)));
        client.cancel(watch_id).await;

        let (pty_id, mut pty_rx) = client
            .open_stream(Request::PtyOpen {
                cwd: root.clone(),
                command: "sh".into(),
                args: vec!["-c".into(), "read line && echo GOT:$line".into()],
                cols: 80,
                rows: 24,
                env: vec![],
            })
            .await
            .unwrap();
        client
            .send_stream_input(pty_id, types::StreamInput::PtyWrite(b"hello-pty\n".to_vec()))
            .await
            .unwrap();
        let (mut output, mut exit_code) = (Vec::new(), None);
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
        while tokio::time::Instant::now() < deadline {
            let r = tokio::time::timeout(std::time::Duration::from_secs(1), pty_rx.recv()).await;
            match r {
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

        // Spawn: stdin + stdout/stderr 分离 + env + 并发流取消隔离
        let (bg_id, _bg_rx) = client
            .open_stream(Request::Spawn {
                cwd: root.clone(),
                command: "sleep".into(),
                args: vec!["30".into()],
                env: vec![],
                timeout_ms: None,
            })
            .await
            .unwrap();
        let (sp_id, mut sp_rx) = client
            .open_stream(Request::Spawn {
                cwd: root.clone(),
                command: "sh".into(),
                args: vec![
                    "-c".into(),
                    "read line; echo \"O:$line:$URSI_TEST_ENV\"; echo \"E:$line\" >&2".into(),
                ],
                env: vec![("URSI_TEST_ENV".into(), "42".into())],
                timeout_ms: Some(5000),
            })
            .await
            .unwrap();
        client.cancel(bg_id).await;
        client
            .send_stream_input(sp_id, types::StreamInput::SpawnStdin(b"hi\n".to_vec()))
            .await
            .unwrap();
        client
            .send_stream_input(sp_id, types::StreamInput::SpawnCloseStdin)
            .await
            .unwrap();
        let (mut sp_out, mut sp_err, mut sp_exit) = (Vec::new(), Vec::new(), None);
        while let Ok(Some(ev)) = tokio::time::timeout(std::time::Duration::from_secs(3), sp_rx.recv()).await {
            match ev {
                StreamEvent::SpawnStdout(b) => sp_out.extend_from_slice(&b),
                StreamEvent::SpawnStderr(b) => sp_err.extend_from_slice(&b),
                StreamEvent::SpawnExit { exit_code, timed_out } => {
                    sp_exit = Some((exit_code, timed_out));
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(String::from_utf8_lossy(&sp_out), "O:hi:42\n");
        assert_eq!(String::from_utf8_lossy(&sp_err), "E:hi\n");
        assert_eq!(sp_exit, Some((Some(0), false)));

        drop(client);
        let _ = server.await;
        let _ = std::fs::remove_dir_all(&dir);
    }
}
