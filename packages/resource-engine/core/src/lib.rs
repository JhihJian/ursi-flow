pub mod error;
pub mod local;
pub mod mux;
pub mod path_guard;
pub mod protocol;
pub mod ssh;
pub mod types;

use std::path::PathBuf;
use std::sync::Arc;

use error::{ResourceError, Result};
use local::dispatch_local;
use protocol::{Request, Response};
use ssh::SshHub;
use types::{
    AgentHandshake, BrowseOutput, DownloadOutput, EntryDto, ExecOutput, GitBranchesDto, GitDiffDto,
    GitStatusDto, ReadOutput, ResourceTarget, WriteOptions, WriteOutput,
};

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
}
