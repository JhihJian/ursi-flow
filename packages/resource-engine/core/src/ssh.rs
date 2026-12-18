//! SSH 设备会话：每台设备一条 `ssh -T` 长连接，上面跑一个 `MuxClient`。
//! 首次连接时探测对端 `ursi-agent`，缺失或版本不匹配就沿同一条管道上传并原子替换。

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
use crate::types::AgentHandshake;

const AGENT_VERSION: &str = env!("CARGO_PKG_VERSION");
const DEFAULT_RELEASE_BASE: &str = "https://github.com/JhihJian/ursi-flow/releases/download";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(60);
const READY: &str = "__URSI_AGENT_READY__";
const NEED_AGENT: &str = "__URSI_NEED_AGENT__:";

struct ReapedChild(Option<Child>);

impl ReapedChild {
    fn new(child: Child) -> Self {
        Self(Some(child))
    }

    fn as_mut(&mut self) -> Option<&mut Child> {
        self.0.as_mut()
    }
}

impl Drop for ReapedChild {
    fn drop(&mut self) {
        let Some(mut child) = self.0.take() else {
            return;
        };
        let _ = child.start_kill();
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                reap_child(child).await;
            });
        } else {
            for _ in 0..20 {
                if matches!(child.try_wait(), Ok(Some(_))) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

async fn reap_child(mut child: Child) {
    // Node/libuv 会接管 SIGCHLD，导致 tokio 孤儿队列收不到信号；主动短轮询 try_wait 回收。
    let mut delay = Duration::from_millis(5);
    for _ in 0..20 {
        tokio::time::sleep(delay).await;
        match child.try_wait() {
            Ok(Some(_)) | Err(_) => return,
            Ok(None) => delay = (delay * 2).min(Duration::from_millis(200)),
        }
    }
    let _ = child.wait().await;
}

struct Session {
    ssh_args: Vec<String>,
    client: Arc<MuxClient>,
    _child: ReapedChild,
}

/// 每台设备一个会话，`client_for` 单飞建连，连接健康且 ssh 参数未变时复用。
pub struct SshHub {
    agent_dir: Option<PathBuf>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    /// 每台设备一把建连锁：并发首连只建一次。
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
}

impl SshHub {
    pub fn new(agent_dir: Option<PathBuf>) -> Self {
        Self {
            agent_dir,
            sessions: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
        }
    }

    pub async fn shutdown(&self) {
        for (_, session) in self.sessions.lock().await.drain() {
            session.client.close();
        }
    }

    pub async fn ping(&self, device: &str, ssh_args: &[String]) -> Result<(u64, AgentHandshake)> {
        let client = self.client_for(device, ssh_args).await?;
        Ok((client.ping().await?, client.handshake.clone()))
    }

    pub async fn client_for(&self, device: &str, ssh_args: &[String]) -> Result<Arc<MuxClient>> {
        let reusable = |s: &Session| !s.client.is_closed() && s.ssh_args == ssh_args;
        if let Some(s) = self.sessions.lock().await.get(device) {
            if reusable(s) {
                return Ok(Arc::clone(&s.client));
            }
        }
        // 每台设备一把锁：并发首连只建一次，拿到锁后再查一遍
        let lock = Arc::clone(
            self.locks
                .lock()
                .await
                .entry(device.to_string())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        );
        let _guard = lock.lock().await;
        if let Some(s) = self.sessions.lock().await.get(device) {
            if reusable(s) {
                return Ok(Arc::clone(&s.client));
            }
        }
        let session = Arc::new(self.establish(ssh_args).await?);
        let client = Arc::clone(&session.client);
        self.sessions.lock().await.insert(device.to_string(), session);
        Ok(client)
    }

    async fn establish(&self, ssh_args: &[String]) -> Result<Session> {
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
                "TCPKeepAlive=yes",
                "-o",
                "ServerAliveInterval=5",
                "-o",
                "ServerAliveCountMax=2",
                "-o",
                "StrictHostKeyChecking=accept-new",
                "-o",
                "LogLevel=ERROR",
                "--",
            ])
            .arg(bootstrap_script(crate::AGENT_FINGERPRINT))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = ReapedChild::new(
            cmd.spawn()
                .map_err(|e| ResourceError::ssh_unavailable(format!("启动 ssh 失败：{e}")))?,
        );
        let c = child.as_mut().expect("child just created");
        let mut stdin = c.stdin.take().ok_or_else(|| ResourceError::ssh_unavailable("无法获取 ssh stdin"))?;
        let stdout = c.stdout.take().ok_or_else(|| ResourceError::ssh_unavailable("无法获取 ssh stdout"))?;
        let mut stderr = c.stderr.take();
        let mut reader = BufReader::new(stdout);

        // 第一行要么是 READY（对端 agent 可用），要么是 __URSI_NEED_AGENT__:<平台>（需要上传）
        let line = Self::read_line(&mut reader, &mut stderr, "ssh 连接与代理握手超时").await?;
        if let Some(tag) = line.strip_prefix(NEED_AGENT) {
            let binary = self.load_agent(tag.trim()).await?;
            stdin
                .write_all(format!("{}\n", binary.len()).as_bytes())
                .await
                .map_err(|e| ResourceError::ssh_unavailable(format!("写入代理头失败：{e}")))?;
            stdin
                .write_all(&binary)
                .await
                .map_err(|e| ResourceError::ssh_unavailable(format!("上传代理失败：{e}")))?;
            stdin
                .flush()
                .await
                .map_err(|e| ResourceError::ssh_unavailable(format!("刷新上传失败：{e}")))?;
            let line = Self::read_line(&mut reader, &mut stderr, "等待远端代理启动超时").await?;
            if line != READY {
                return Err(ResourceError::ssh_unavailable(format!("远端代理启动异常：{line}")));
            }
        }
        let client = MuxClient::connect(reader, stdin).await?;
        Ok(Session {
            ssh_args: ssh_args.to_vec(),
            client,
            _child: child,
        })
    }

    async fn read_line(
        reader: &mut BufReader<tokio::process::ChildStdout>,
        stderr: &mut Option<tokio::process::ChildStderr>,
        timeout_msg: &str,
    ) -> Result<String> {
        let mut line = String::new();
        let n = timeout(CONNECT_TIMEOUT, reader.read_line(&mut line))
            .await
            .map_err(|_| ResourceError::ssh_unavailable(timeout_msg))?
            .map_err(|e| ResourceError::ssh_unavailable(format!("读取远端握手失败：{e}")))?;
        let trimmed = line.trim().to_string();
        if n == 0 || !(trimmed.starts_with(READY) || trimmed.starts_with(NEED_AGENT)) {
            let detail = stderr_first_line(stderr).await;
            return Err(ResourceError::ssh_unavailable(format!(
                "ssh 连接失败：{}",
                detail.unwrap_or_else(|| if trimmed.is_empty() { "通道提前关闭".into() } else { trimmed })
            )));
        }
        Ok(trimmed)
    }

    /// 读取 `native/ursi-agent.<os>-<arch>`，本地没有或版本过期时从 Release 下载（可关闭）。
    async fn load_agent(&self, tag: &str) -> Result<Vec<u8>> {
        if tag.is_empty() || !tag.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_') {
            return Err(ResourceError::ssh_unavailable(format!("非法的远端平台标识：{tag}")));
        }
        let dir = self.agent_dir.as_ref().ok_or_else(|| {
            ResourceError::ssh_unavailable(format!("远端缺少 ursi-agent（{tag}），且未配置本地代理产物目录"))
        })?;
        let candidate = dir.join(format!("ursi-agent.{tag}"));
        let auto_download = std::env::var("URSI_AGENT_AUTO_DOWNLOAD")
            .map(|v| v != "0" && !v.eq_ignore_ascii_case("false"))
            .unwrap_or(true);
        let fingerprint = crate::AGENT_FINGERPRINT;
        let stale = |path: &PathBuf| {
            ResourceError::ssh_unavailable(format!(
                "本地缓存的代理二进制已过期（{}，期望指纹 {fingerprint}），请重新构建或发布对应平台代理",
                path.display()
            ))
        };
        if let Ok(bytes) = std::fs::read(&candidate) {
            // 产物里嵌着完整源码指纹，不匹配就是旧版或协议不一致
            if bytes.windows(fingerprint.len()).any(|w| w == fingerprint.as_bytes()) {
                return Ok(bytes);
            }
            if !auto_download {
                return Err(stale(&candidate));
            }
        } else if !auto_download {
            return Err(ResourceError::ssh_unavailable(format!(
                "未找到目标平台代理二进制：{}",
                candidate.display()
            )));
        }
        let base = std::env::var("URSI_AGENT_RELEASE_BASE_URL")
            .ok()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| format!("{DEFAULT_RELEASE_BASE}/ursi-agent-v{AGENT_VERSION}"));
        download(&format!("{}/ursi-agent.{tag}", base.trim_end_matches('/')), &candidate).await?;
        std::fs::read(&candidate)
            .map_err(|e| ResourceError::ssh_unavailable(format!("读取已下载的代理二进制失败：{e}")))
    }
}

async fn stderr_first_line(stderr: &mut Option<tokio::process::ChildStderr>) -> Option<String> {
    let mut reader = BufReader::new(stderr.take()?);
    let mut line = String::new();
    let _ = timeout(Duration::from_millis(500), reader.read_line(&mut line)).await;
    let trimmed = line.trim().to_string();
    (!trimmed.is_empty()).then_some(trimmed)
}

/// 下载到临时文件再原子改名，失败不留半成品。
async fn download(url: &str, dest: &std::path::Path) -> Result<()> {
    let parent = dest.parent().ok_or_else(|| ResourceError::ssh_unavailable(format!("代理缓存路径无效：{}", dest.display())))?;
    std::fs::create_dir_all(parent)
        .map_err(|e| ResourceError::ssh_unavailable(format!("创建代理缓存目录失败（{}）：{e}", parent.display())))?;
    let tmp = parent.join(format!(
        ".{}.tmp.{}",
        dest.file_name().and_then(|n| n.to_str()).unwrap_or("ursi-agent"),
        std::process::id()
    ));
    let cleanup = |tmp: &PathBuf| {
        let _ = std::fs::remove_file(tmp);
    };
    let curl = std::env::var_os("URSI_CURL_BIN").unwrap_or_else(|| "curl".into());
    let mut cmd = Command::new(curl);
    cmd.args(["-fsSL", "--connect-timeout", "10", "--max-time", "60", "-o"])
        .arg(&tmp)
        .arg(url)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let mut child = ReapedChild::new(
        cmd.spawn()
            .map_err(|e| ResourceError::ssh_unavailable(format!("启动 curl 下载代理失败（{url}）：{e}")))?,
    );
    let stderr = child.as_mut().and_then(|c| c.stderr.take());
    let stderr_task = tokio::spawn(async move {
        let mut buf = Vec::new();
        if let Some(mut s) = stderr {
            let _ = tokio::io::AsyncReadExt::read_to_end(&mut s, &mut buf).await;
        }
        buf
    });
    let status = match timeout(DOWNLOAD_TIMEOUT, child.as_mut().unwrap().wait()).await {
        Ok(Ok(s)) => s,
        Ok(Err(e)) => {
            stderr_task.abort();
            cleanup(&tmp);
            return Err(ResourceError::ssh_unavailable(format!("启动 curl 下载代理失败（{url}）：{e}")));
        }
        Err(_) => {
            stderr_task.abort();
            cleanup(&tmp);
            return Err(ResourceError::ssh_unavailable(format!("下载远端代理超时：{url}")));
        }
    };
    let stderr_bytes = stderr_task.await.unwrap_or_default();
    if !status.success() {
        cleanup(&tmp);
        let stderr = String::from_utf8_lossy(&stderr_bytes).trim().to_string();
        return Err(ResourceError::ssh_unavailable(format!(
            "未找到目标平台代理二进制（{}），且从 {url} 下载失败{}",
            dest.display(),
            if stderr.is_empty() { String::new() } else { format!("：{stderr}") }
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
        cleanup(&tmp);
        ResourceError::ssh_unavailable(format!("保存代理二进制失败（{}）：{e}", dest.display()))
    })
}

/// 远端 shell：有匹配版本的 agent 就 exec 它，否则报平台并等一个二进制流，原子替换后 exec。
fn bootstrap_script(version: &str) -> String {
    format!(
        r#"sh -c '
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
BIN="$HOME/.local/share/ursi/bin/ursi-agent"
if [ -x "$BIN" ] && [ "$("$BIN" --version 2>/dev/null)" = "ursi-agent {version}" ]; then
  printf "{READY}\n"
  exec "$BIN" --stdio
fi
OS=$(uname -s | tr "[:upper:]" "[:lower:]")
ARCH=$(uname -m)
case "$ARCH" in
  x86_64|amd64) ARCH="x64" ;;
  arm64|aarch64) ARCH="arm64" ;;
esac
printf "{NEED_AGENT}%s-%s\n" "$OS" "$ARCH"
IFS= read -r SIZE || exit 1
DIR=$(dirname "$BIN")
mkdir -p "$DIR" || exit 1
TMP="$DIR/.ursi-agent.tmp.$$"
head -c "$SIZE" > "$TMP" || {{ rm -f "$TMP"; exit 1; }}
chmod +x "$TMP" || {{ rm -f "$TMP"; exit 1; }}
mv -f "$TMP" "$BIN" || {{ rm -f "$TMP"; exit 1; }}
printf "{READY}\n"
exec "$BIN" --stdio
'"#
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Request, Response};
    use std::os::unix::fs::PermissionsExt;

    fn write_exec(path: &std::path::Path, content: &str) {
        std::fs::write(path, content).unwrap();
        let mut perms = std::fs::metadata(path).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(path, perms).unwrap();
    }

    #[tokio::test]
    async fn ssh_hub_bootstraps_uploads_and_reuses_agent() {
        let base = std::env::temp_dir().join(format!("ursi-ssh-hub-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (agent_dir, fake_home, work_dir) = (base.join("agents"), base.join("remote-home"), base.join("work"));
        for d in [&agent_dir, &fake_home, &work_dir] {
            std::fs::create_dir_all(d).unwrap();
        }
        let os = std::env::consts::OS.to_lowercase();
        let arch = match std::env::consts::ARCH {
            "x86_64" => "x64",
            "aarch64" => "arm64",
            other => other,
        };
        let pkg = PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf();
        let src = [pkg.join("target/debug/ursi-agent"), pkg.join("native").join(format!("ursi-agent.{os}-{arch}"))]
            .into_iter()
            .find(|p| p.exists());
        let Some(src) = src else {
            let _ = std::fs::remove_dir_all(&base);
            return;
        };
        std::fs::copy(&src, agent_dir.join(format!("ursi-agent.{os}-{arch}"))).unwrap();

        // 假 ssh：吃掉 `--` 之前的所有参数，在 fake HOME 里跑脚本
        let mock_ssh = base.join("mock-ssh.sh");
        write_exec(
            &mock_ssh,
            &format!(
                "#!/usr/bin/env bash\nset -e\nwhile [ \"$#\" -gt 0 ]; do\n  if [ \"$1\" = \"--\" ]; then shift; break; fi\n  shift\ndone\nexport HOME=\"{}\"\neval \"$1\"\n",
                fake_home.display()
            ),
        );
        unsafe {
            std::env::set_var("URSI_SSH_BIN", &mock_ssh);
        }

        let hub = SshHub::new(Some(agent_dir));
        let client = hub.client_for("mock-dev", &["mock-dev".into()]).await.unwrap();
        let work_real = std::fs::canonicalize(&work_dir).unwrap().to_string_lossy().into_owned();
        let resp = client
            .call(Request::Exec {
                cwd: work_real,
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
        // agent 被原子上传到了远端 HOME，ping 走同一条会话
        assert!(fake_home.join(".local/share/ursi/bin/ursi-agent").exists());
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
        let (release_dir, agent_dir) = (base.join("release"), base.join("agents"));
        std::fs::create_dir_all(&release_dir).unwrap();
        std::fs::create_dir_all(&agent_dir).unwrap();
        let release = release_dir.join("ursi-agent.linux-arm64");
        std::fs::write(&release, b"fake-ursi-agent-binary").unwrap();
        unsafe {
            std::env::set_var("URSI_AGENT_RELEASE_BASE_URL", format!("file://{}", release_dir.display()));
            std::env::remove_var("URSI_AGENT_AUTO_DOWNLOAD");
        }
        let hub = SshHub::new(Some(agent_dir.clone()));
        assert_eq!(hub.load_agent("linux-arm64").await.unwrap(), b"fake-ursi-agent-binary");
        assert!(agent_dir.join("ursi-agent.linux-arm64").exists());

        // 缓存里是没有版本串的旧产物：关掉自动下载时报「已过期」，打开时从 release 刷新
        unsafe {
            std::env::set_var("URSI_AGENT_AUTO_DOWNLOAD", "0");
        }
        assert!(hub.load_agent("linux-arm64").await.unwrap_err().message.contains("已过期"));
        let fresh = format!("fresh-ursi-agent-{}", crate::AGENT_FINGERPRINT).into_bytes();
        std::fs::write(&release, &fresh).unwrap();
        unsafe {
            std::env::remove_var("URSI_AGENT_AUTO_DOWNLOAD");
        }
        assert_eq!(hub.load_agent("linux-arm64").await.unwrap(), fresh);
        assert_eq!(hub.load_agent("linux-arm64").await.unwrap(), fresh);
        assert!(hub.load_agent("../evil").await.unwrap_err().message.contains("非法的远端平台标识"));
        unsafe {
            std::env::remove_var("URSI_AGENT_RELEASE_BASE_URL");
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
