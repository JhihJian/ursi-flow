use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;

use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::Mutex;
use tokio::time::{timeout, Duration};

use crate::error::{ResourceError, Result};
use crate::mux::MuxClient;

const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_RELEASE_DOWNLOAD_BASE: &str =
    "https://github.com/JhihJian/ursi-flow/releases/download";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const READY_MARKER: &str = "__URSI_AGENT_READY__";

struct DeviceSession {
    ssh_args: Vec<String>,
    client: Arc<MuxClient>,
    _child: Child,
}

/// Manages persistent multiplexed SSH connections to remote devices.
pub struct SshHub {
    agent_dir: Option<PathBuf>,
    sessions: Mutex<HashMap<String, Arc<DeviceSession>>>,
    connect_locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl SshHub {
    pub fn new(agent_dir: Option<PathBuf>) -> Self {
        Self {
            agent_dir,
            sessions: Mutex::new(HashMap::new()),
            connect_locks: Mutex::new(HashMap::new()),
        }
    }

    async fn device_lock(&self, device: &str) -> Arc<Mutex<()>> {
        let mut locks = self.connect_locks.lock().await;
        Arc::clone(
            locks
                .entry(device.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    }

    /// Get an existing healthy session or establish a single-flight SSH MuxClient for `device`.
    pub async fn client_for(&self, device: &str, ssh_args: &[String]) -> Result<Arc<MuxClient>> {
        if let Some(session) = self.sessions.lock().await.get(device).cloned() {
            if !session.client.is_closed() && session.ssh_args == ssh_args {
                return Ok(Arc::clone(&session.client));
            }
        }

        let lock = self.device_lock(device).await;
        let _guard = lock.lock().await;

        // Re-check after acquiring per-device single-flight lock.
        if let Some(session) = self.sessions.lock().await.get(device).cloned() {
            if !session.client.is_closed() && session.ssh_args == ssh_args {
                return Ok(Arc::clone(&session.client));
            }
        }

        let session = self.establish_session(ssh_args).await?;
        let client = Arc::clone(&session.client);
        self.sessions
            .lock()
            .await
            .insert(device.to_string(), Arc::new(session));
        Ok(client)
    }

    /// Close and drop all active SSH child sessions.
    pub async fn shutdown(&self) {
        let mut sessions = self.sessions.lock().await;
        sessions.clear();
    }

    pub async fn ping(&self, device: &str, ssh_args: &[String]) -> Result<(u64, crate::types::AgentHandshake)> {
        let client = self.client_for(device, ssh_args).await?;
        let rtt_ms = client.ping().await?;
        Ok((rtt_ms, client.handshake.clone()))
    }

    async fn establish_session(&self, ssh_args: &[String]) -> Result<DeviceSession> {
        let ssh_bin = std::env::var_os("URSI_SSH_BIN").unwrap_or_else(|| "ssh".into());
        let mut cmd = Command::new(ssh_bin);
        cmd.args(ssh_args)
            .args([
                "-T",
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-o",
                "LogLevel=ERROR",
                "--",
            ])
            .arg(bootstrap_probe_script(crate::AGENT_FINGERPRINT))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);

        let mut child = cmd.spawn().map_err(|e| {
            ResourceError::ssh_unavailable(format!("启动 ssh 失败：{e}"))
        })?;

        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| ResourceError::ssh_unavailable("无法获取 ssh stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| ResourceError::ssh_unavailable("无法获取 ssh stdout"))?;
        let stderr = child.stderr.take();

        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let probe_line = loop {
            line.clear();
            let n = timeout(CONNECT_TIMEOUT, reader.read_line(&mut line))
                .await
                .map_err(|_| ResourceError::ssh_unavailable("ssh 连接与代理握手超时"))?
                .map_err(|e| ResourceError::ssh_unavailable(format!("读取远端握手失败：{e}")))?;
            if n == 0 {
                let err_msg = read_stderr_first_line(stderr).await;
                return Err(ResourceError::ssh_unavailable(format!(
                    "ssh 连接失败：{}",
                    err_msg.unwrap_or_else(|| "通道提前关闭".to_string())
                )));
            }
            let trimmed = line.trim();
            if trimmed.starts_with(READY_MARKER) || trimmed.starts_with("__URSI_NEED_AGENT__:") {
                break trimmed.to_string();
            }
        };

        if let Some(target_tag) = probe_line.strip_prefix("__URSI_NEED_AGENT__:") {
            let binary_bytes = self.load_agent_binary(target_tag.trim()).await?;
            let header = format!("{}\n", binary_bytes.len());
            stdin
                .write_all(header.as_bytes())
                .await
                .map_err(|e| ResourceError::ssh_unavailable(format!("写入代理头失败：{e}")))?;
            stdin
                .write_all(&binary_bytes)
                .await
                .map_err(|e| ResourceError::ssh_unavailable(format!("上传代理失败：{e}")))?;
            stdin
                .flush()
                .await
                .map_err(|e| ResourceError::ssh_unavailable(format!("刷新上传失败：{e}")))?;

            loop {
                line.clear();
                let n = timeout(CONNECT_TIMEOUT, reader.read_line(&mut line))
                    .await
                    .map_err(|_| ResourceError::ssh_unavailable("等待远端代理启动超时"))?
                    .map_err(|e| ResourceError::ssh_unavailable(format!("等待代理启动失败：{e}")))?;
                if n == 0 {
                    let err_msg = read_stderr_first_line(stderr).await;
                    return Err(ResourceError::ssh_unavailable(format!(
                        "远端代理启动失败：{}",
                        err_msg.unwrap_or_else(|| "未知错误".to_string())
                    )));
                }
                if line.trim() == READY_MARKER {
                    break;
                }
            }
        }

        // Unwrap BufReader preserving any already-buffered bytes (none expected before HelloAck).
        let client = MuxClient::connect(reader, stdin).await?;
        Ok(DeviceSession {
            ssh_args: ssh_args.to_vec(),
            client,
            _child: child,
        })
    }

    async fn load_agent_binary(&self, target_tag: &str) -> Result<Vec<u8>> {
        validate_target_tag(target_tag)?;
        let dir = self.agent_dir.as_ref().ok_or_else(|| {
            ResourceError::ssh_unavailable(format!(
                "远端缺少 ursi-agent（{target_tag}），且未配置本地代理产物目录"
            ))
        })?;
        let candidate = dir.join(format!("ursi-agent.{target_tag}"));
        let auto_download = std::env::var("URSI_AGENT_AUTO_DOWNLOAD")
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or(true);
        if candidate.exists() {
            let bytes = std::fs::read(&candidate).map_err(|e| {
                ResourceError::ssh_unavailable(format!(
                    "读取目标平台代理二进制失败（{}）：{e}",
                    candidate.display()
                ))
            })?;
            if bytes_contain(&bytes, AGENT_VERSION.as_bytes()) {
                return Ok(bytes);
            }
            if !auto_download {
                return Err(ResourceError::ssh_unavailable(format!(
                    "本地缓存的代理二进制已过期（{}，期望版本 {}），请重新构建或发布对应平台代理",
                    candidate.display(),
                    AGENT_VERSION
                )));
            }
        }

        if !auto_download {
            return Err(ResourceError::ssh_unavailable(format!(
                "未找到目标平台代理二进制：{}",
                candidate.display()
            )));
        }

        let url = agent_download_url(target_tag);
        download_agent_binary(&url, &candidate).await?;
        std::fs::read(&candidate).map_err(|e| {
            ResourceError::ssh_unavailable(format!(
                "读取已下载的代理二进制失败（{}）：{e}",
                candidate.display()
            ))
        })
    }
}

fn bytes_contain(haystack: &[u8], needle: &[u8]) -> bool {
    !needle.is_empty() && haystack.windows(needle.len()).any(|w| w == needle)
}

fn validate_target_tag(tag: &str) -> Result<()> {
    if tag.is_empty()
        || !tag
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
    {
        return Err(ResourceError::ssh_unavailable(format!(
            "非法的远端平台标识：{tag}"
        )));
    }
    Ok(())
}

fn agent_download_url(target_tag: &str) -> String {
    let base = std::env::var("URSI_AGENT_RELEASE_BASE_URL")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{DEFAULT_RELEASE_DOWNLOAD_BASE}/ursi-agent-v{AGENT_VERSION}"));
    format!("{}/ursi-agent.{target_tag}", base.trim_end_matches('/'))
}

async fn download_agent_binary(url: &str, dest: &std::path::Path) -> Result<()> {
    let parent = dest.parent().ok_or_else(|| {
        ResourceError::ssh_unavailable(format!("代理缓存路径无效：{}", dest.display()))
    })?;
    std::fs::create_dir_all(parent).map_err(|e| {
        ResourceError::ssh_unavailable(format!("创建代理缓存目录失败（{}）：{e}", parent.display()))
    })?;

    let tmp = parent.join(format!(
        ".{}.tmp.{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("ursi-agent"),
        std::process::id()
    ));
    let curl_bin = std::env::var_os("URSI_CURL_BIN").unwrap_or_else(|| "curl".into());
    let mut cmd = Command::new(curl_bin);
    cmd.args([
        "-fsSL",
        "--connect-timeout",
        "10",
        "--max-time",
        "60",
        "-o",
    ])
    .arg(&tmp)
    .arg(url)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped())
    .kill_on_drop(true);

    let output = timeout(DOWNLOAD_TIMEOUT, cmd.output())
        .await
        .map_err(|_| {
            let _ = std::fs::remove_file(&tmp);
            ResourceError::ssh_unavailable(format!("下载远端代理超时：{url}"))
        })?
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            ResourceError::ssh_unavailable(format!("启动 curl 下载代理失败（{url}）：{e}"))
        })?;

    if !output.status.success() {
        let _ = std::fs::remove_file(&tmp);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(ResourceError::ssh_unavailable(format!(
            "未找到目标平台代理二进制（{}），且从 {url} 下载失败{}",
            dest.display(),
            if stderr.is_empty() {
                String::new()
            } else {
                format!("：{stderr}")
            }
        )));
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = std::fs::metadata(&tmp) {
            let mut perms = meta.permissions();
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(&tmp, perms);
        }
    }

    std::fs::rename(&tmp, dest).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        ResourceError::ssh_unavailable(format!("保存代理二进制失败（{}）：{e}", dest.display()))
    })
}

async fn read_stderr_first_line(stderr: Option<tokio::process::ChildStderr>) -> Option<String> {
    let stderr = stderr?;
    let mut reader = BufReader::new(stderr);
    let mut line = String::new();
    let _ = timeout(Duration::from_millis(500), reader.read_line(&mut line)).await;
    let trimmed = line.trim().to_string();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed)
    }
}

/// POSIX shell script that either execs an existing matching `ursi-agent --stdio`
/// or requests an atomic upload of the static binary over the same SSH stdin stream.
fn bootstrap_probe_script(version: &str) -> String {
    format!(
        r#"sh -c '
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
BIN="$HOME/.local/share/ursi/bin/ursi-agent"
if [ -x "$BIN" ] && [ "$("$BIN" --version 2>/dev/null)" = "ursi-agent {version}" ]; then
  printf "{READY_MARKER}\n"
  exec "$BIN" --stdio
fi
OS=$(uname -s | tr "[:upper:]" "[:lower:]")
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
esac
printf "__URSI_NEED_AGENT__:%s-%s\n" "$OS" "$ARCH"
IFS= read -r SIZE || exit 1
DIR=$(dirname "$BIN")
mkdir -p "$DIR" || exit 1
TMP="$DIR/.ursi-agent.tmp.$$"
head -c "$SIZE" > "$TMP" || {{ rm -f "$TMP"; exit 1; }}
chmod +x "$TMP" || {{ rm -f "$TMP"; exit 1; }}
mv -f "$TMP" "$BIN" || {{ rm -f "$TMP"; exit 1; }}
printf "{READY_MARKER}\n"
exec "$BIN" --stdio
'"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Request, Response};
    use std::os::unix::fs::PermissionsExt;

    #[tokio::test]
    async fn ssh_hub_bootstraps_uploads_and_reuses_agent() {
        let base = std::env::temp_dir().join(format!("ursi-ssh-hub-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let agent_dir = base.join("agents");
        let fake_home = base.join("remote-home");
        let work_dir = base.join("work");
        std::fs::create_dir_all(&agent_dir).unwrap();
        std::fs::create_dir_all(&fake_home).unwrap();
        std::fs::create_dir_all(&work_dir).unwrap();

        let os = std::env::consts::OS.to_lowercase();
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            other => other,
        };
        let built_agent = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("target")
            .join("debug")
            .join("ursi-agent");
        // Ensure agent binary is available for test (build if needed, or copy from release native dir).
        let native_agent = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .join("native")
            .join(format!("ursi-agent.{os}-{arch}"));
        let src_agent = if built_agent.exists() {
            built_agent
        } else {
            native_agent
        };
        if !src_agent.exists() {
            // Skip gracefully if ursi-agent binary hasn't been compiled yet.
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
        std::fs::copy(&src_agent, agent_dir.join(format!("ursi-agent.{os}-{arch}"))).unwrap();

        // Mock ssh executable that ignores ssh options before "--" and runs the script with HOME=fake_home.
        let mock_ssh = base.join("mock-ssh.sh");
        std::fs::write(
            &mock_ssh,
            format!(
                "#!/usr/bin/env bash\nset -e\nwhile [ \"$#\" -gt 0 ]; do\n  if [ \"$1\" = \"--\" ]; then shift; break; fi\n  shift\ndone\nexport HOME=\"{}\"\neval \"$1\"\n",
                fake_home.display()
            ),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&mock_ssh).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&mock_ssh, perms).unwrap();
        unsafe {
            std::env::set_var("URSI_SSH_BIN", &mock_ssh);
        }

        let hub = SshHub::new(Some(agent_dir));
        let client = hub.client_for("mock-dev", &["mock-dev".into()]).await.unwrap();
        let work_real = std::fs::canonicalize(&work_dir)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let resp = client
            .call(Request::Exec {
                root: work_real.clone(),
                segments: vec![],
                command: "echo".into(),
                args: vec!["bootstrap-ok".into()],
                timeout_ms: Some(5000),
            })
            .await
            .unwrap();
        match resp {
            Response::Exec(e) => {
                assert_eq!(e.exit_code, 0);
                assert_eq!(e.stdout.trim(), "bootstrap-ok");
            }
            _ => panic!("expected exec response"),
        }

        // Verify agent binary was uploaded atomically into remote HOME.
        assert!(fake_home.join(".local/share/ursi/bin/ursi-agent").exists());

        // Verify ping over the live mux session.
        let (rtt_ms, hs) = hub.ping("mock-dev", &["mock-dev".into()]).await.unwrap();
        assert!(rtt_ms < 5000);
        assert_eq!(hs.version, env!("CARGO_PKG_VERSION"));

        hub.shutdown().await;

        unsafe {
            std::env::remove_var("URSI_SSH_BIN");
        }
        drop(client);
        drop(hub);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn ssh_hub_downloads_missing_agent_on_demand() {
        let base = std::env::temp_dir().join(format!("ursi-ssh-download-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let release_dir = base.join("release");
        let agent_dir = base.join("agents");
        std::fs::create_dir_all(&release_dir).unwrap();
        std::fs::create_dir_all(&agent_dir).unwrap();

        let payload = b"fake-ursi-agent-binary";
        std::fs::write(release_dir.join("ursi-agent.linux-arm64"), payload).unwrap();

        let file_url = format!("file://{}", release_dir.display());
        unsafe {
            std::env::set_var("URSI_AGENT_RELEASE_BASE_URL", &file_url);
            std::env::remove_var("URSI_AGENT_AUTO_DOWNLOAD");
        }

        let hub = SshHub::new(Some(agent_dir.clone()));
        let bytes = hub.load_agent_binary("linux-arm64").await.unwrap();
        assert_eq!(bytes, payload);
        assert!(agent_dir.join("ursi-agent.linux-arm64").exists());

        // Stale cached binary without AGENT_VERSION is rejected when auto-download is disabled,
        // and refreshed from release when auto-download is enabled.
        unsafe {
            std::env::set_var("URSI_AGENT_AUTO_DOWNLOAD", "0");
        }
        let stale_err = hub.load_agent_binary("linux-arm64").await.unwrap_err();
        assert!(stale_err.message.contains("已过期"));

        let fresh_payload = format!("fresh-ursi-agent-{}", AGENT_VERSION).into_bytes();
        std::fs::write(release_dir.join("ursi-agent.linux-arm64"), &fresh_payload).unwrap();
        unsafe {
            std::env::remove_var("URSI_AGENT_AUTO_DOWNLOAD");
        }
        let refreshed = hub.load_agent_binary("linux-arm64").await.unwrap();
        assert_eq!(refreshed, fresh_payload);
        let cached = hub.load_agent_binary("linux-arm64").await.unwrap();
        assert_eq!(cached, fresh_payload);

        // Reject invalid platform tags to prevent path traversal.
        let err = hub.load_agent_binary("../evil").await.unwrap_err();
        assert!(err.message.contains("非法的远端平台标识"));

        unsafe {
            std::env::remove_var("URSI_AGENT_RELEASE_BASE_URL");
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
