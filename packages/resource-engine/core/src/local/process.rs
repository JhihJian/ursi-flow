//! 进程类操作：一次性命令与交互终端。参数是工作目录，不做根内校验。

use std::io::Write;
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, Semaphore};
use tokio::time::timeout;

use crate::error::{ResourceError, Result};
use crate::path_guard::resolve_cwd;
use crate::types::{ExecOutput, SpawnSignal, StreamEvent, StreamInput};

const MAX_EXEC_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXEC: usize = 16;

fn exec_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(MAX_CONCURRENT_EXEC))
}

/// 超时、Cancel 或连接断开导致 future 被 drop 时，强杀整个进程组。
struct ProcessGroupGuard(Option<u32>);

impl ProcessGroupGuard {
    fn disarm(&mut self) {
        self.0 = None;
    }

    /// 向整个进程组发送信号，不解除守卫。
    fn signal(&self, signo: i32) {
        #[cfg(unix)]
        if let Some(pid) = self.0 {
            extern "C" {
                fn kill(pid: i32, sig: i32) -> i32;
            }
            // SAFETY: 向负 pid（进程组）发信号，不涉及内存。
            unsafe { kill(-(pid as i32), signo) };
        }
        let _ = signo;
    }

    /// 立即强杀整个进程组，并解除守卫。
    fn kill(&mut self) {
        self.signal(9);
        self.disarm();
    }
}

impl Drop for ProcessGroupGuard {
    fn drop(&mut self) {
        self.kill();
    }
}

pub async fn exec(cwd: &str, command: &str, args: &[String], timeout_ms: Option<u64>) -> Result<ExecOutput> {
    if command.trim().is_empty() {
        return Err(ResourceError::bad_request("command 不能为空"));
    }
    let cwd = resolve_cwd(cwd)?;
    let _permit = match timeout(Duration::from_secs(2), exec_semaphore().acquire()).await {
        Ok(Ok(permit)) => permit,
        Ok(Err(_)) => return Err(ResourceError::io(500, "exec 信号量已关闭")),
        Err(_) => return Err(ResourceError::io(429, "exec 并发已满，请稍后重试")),
    };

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
    match timeout(dur, child.wait()).await {
        Ok(res) => {
            pg.disarm();
            let status = res.map_err(|e| ResourceError::io(500, format!("执行失败：{e}")))?;
            let cap = |b: Vec<u8>| String::from_utf8_lossy(&b[..b.len().min(MAX_EXEC_OUTPUT_BYTES)]).into_owned();
            Ok(ExecOutput {
                exit_code: status.code().unwrap_or(-1),
                stdout: cap(stdout.await.unwrap_or_default()),
                stderr: cap(stderr.await.unwrap_or_default()),
                timed_out: false,
            })
        }
        Err(_) => {
            pg.kill();
            let _ = child.kill().await;
            let _ = child.wait().await;
            stdout.abort();
            stderr.abort();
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
                _ => {}
            }
        }
        let _ = killer.kill();
    });
    Ok((input_tx, handle))
}

fn spawn_pipe_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
    pipe: Option<R>,
    tx: mpsc::UnboundedSender<StreamEvent>,
    make_event: fn(Vec<u8>) -> StreamEvent,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        let Some(mut reader) = pipe else { return };
        let mut buf = vec![0u8; 8192];
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(make_event(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
            }
        }
    })
}

/// 非 PTY 流式执行：独立 stdin/stdout/stderr 管道，支持写 stdin、关 stdin、发信号与超时进程组清理。
pub fn open_spawn(
    cwd: &str,
    command: &str,
    args: &[String],
    env: &[(String, String)],
    timeout_ms: Option<u64>,
    tx: mpsc::UnboundedSender<StreamEvent>,
) -> Result<(mpsc::UnboundedSender<StreamInput>, tokio::task::JoinHandle<()>)> {
    if command.trim().is_empty() {
        return Err(ResourceError::bad_request("command 不能为空"));
    }
    let cwd = resolve_cwd(cwd)?;
    let mut cmd = Command::new(command);
    cmd.args(args)
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for (k, v) in env {
        cmd.env(k, v);
    }
    #[cfg(unix)]
    cmd.process_group(0);
    let mut child = cmd
        .spawn()
        .map_err(|e| ResourceError::io(500, format!("启动命令失败：{e}")))?;

    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<StreamInput>();
    let handle = tokio::spawn(async move {
        let mut pg = ProcessGroupGuard(child.id());
        let mut stdin = child.stdin.take();
        let stdout_task = spawn_pipe_reader(child.stdout.take(), tx.clone(), StreamEvent::SpawnStdout);
        let stderr_task = spawn_pipe_reader(child.stderr.take(), tx.clone(), StreamEvent::SpawnStderr);

        let deadline = timeout_ms.map(|ms| tokio::time::Instant::now() + Duration::from_millis(ms));
        let mut input_open = true;
        let mut timed_out = false;
        let mut exit_code: Option<i32> = None;

        loop {
            tokio::select! {
                status = child.wait() => {
                    pg.disarm();
                    exit_code = status.ok().and_then(|s| s.code());
                    break;
                }
                _ = async {
                    match deadline {
                        Some(d) => tokio::time::sleep_until(d).await,
                        None => std::future::pending::<()>().await,
                    }
                } => {
                    timed_out = true;
                    pg.kill();
                    let _ = child.kill().await;
                    let _ = child.wait().await;
                    break;
                }
                msg = input_rx.recv(), if input_open => {
                    match msg {
                        Some(StreamInput::SpawnStdin(data)) => {
                            if let Some(w) = stdin.as_mut() {
                                if w.write_all(&data).await.is_err() || w.flush().await.is_err() {
                                    stdin = None;
                                }
                            }
                        }
                        Some(StreamInput::SpawnCloseStdin) => {
                            if let Some(mut w) = stdin.take() {
                                let _ = w.shutdown().await;
                            }
                        }
                        Some(StreamInput::SpawnKill(sig)) => {
                            let signo = match sig {
                                SpawnSignal::Term => 15,
                                SpawnSignal::Kill => 9,
                            };
                            pg.signal(signo);
                        }
                        Some(_) => {}
                        None => {
                            input_open = false;
                        }
                    }
                }
            }
        }

        // 等 stdout/stderr 读到 EOF 再发 SpawnExit，避免尾部输出被丢弃。
        let _ = tokio::time::timeout(Duration::from_millis(200), async {
            let _ = tokio::join!(stdout_task, stderr_task);
        })
        .await;
        let _ = tx.send(StreamEvent::SpawnExit { exit_code, timed_out });
    });
    Ok((input_tx, handle))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::Path;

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
    async fn open_spawn_separates_stdout_stderr_and_supports_stdin() {
        let dir = std::env::temp_dir().join(format!("ursi-spawn-io-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (input, task) = open_spawn(
            dir.to_str().unwrap(),
            "sh",
            &[
                "-c".to_string(),
                "cat | while IFS= read -r line; do echo \"OUT:$line\"; echo \"ERR:$line\" >&2; done".to_string(),
            ],
            &[],
            Some(5_000),
            tx,
        )
        .unwrap();
        input.send(StreamInput::SpawnStdin(b"alpha\nbeta\n".to_vec())).unwrap();
        input.send(StreamInput::SpawnCloseStdin).unwrap();

        let (mut stdout, mut stderr) = (Vec::new(), Vec::new());
        let mut exit = None;
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
            match ev {
                StreamEvent::SpawnStdout(b) => stdout.extend_from_slice(&b),
                StreamEvent::SpawnStderr(b) => stderr.extend_from_slice(&b),
                StreamEvent::SpawnExit { exit_code, timed_out } => {
                    exit = Some((exit_code, timed_out));
                    break;
                }
                _ => {}
            }
        }
        assert_eq!(String::from_utf8_lossy(&stdout), "OUT:alpha\nOUT:beta\n");
        assert_eq!(String::from_utf8_lossy(&stderr), "ERR:alpha\nERR:beta\n");
        assert_eq!(exit, Some((Some(0), false)));
        task.abort();
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn open_spawn_timeout_and_kill_clean_process_group() {
        let dir = std::env::temp_dir().join(format!("ursi-spawn-kill-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let pid_file = dir.join("child.pid");
        let script = format!("sleep 30 & echo $! > {}; wait", pid_file.display());

        // 1. Timeout kills process group and emits timed_out = true
        let (tx, mut rx) = mpsc::unbounded_channel();
        let (_input, task) = open_spawn(
            dir.to_str().unwrap(),
            "sh",
            &["-c".to_string(), script.clone()],
            &[],
            Some(150),
            tx,
        )
        .unwrap();
        let mut timed_out_exit = None;
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await {
            if let StreamEvent::SpawnExit { timed_out, .. } = ev {
                timed_out_exit = Some(timed_out);
                break;
            }
        }
        assert_eq!(timed_out_exit, Some(true));
        if let Ok(raw) = fs::read_to_string(&pid_file) {
            let pid = raw.trim();
            if !pid.is_empty() {
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert!(!Path::new(&format!("/proc/{pid}")).exists(), "grandchild {pid} leaked after timeout");
            }
        }
        task.abort();

        // 2. SpawnKill kills process group and emits exit
        let _ = fs::remove_file(&pid_file);
        let (tx2, mut rx2) = mpsc::unbounded_channel();
        let (input2, task2) = open_spawn(
            dir.to_str().unwrap(),
            "sh",
            &["-c".to_string(), script],
            &[],
            None,
            tx2,
        )
        .unwrap();
        for _ in 0..40 {
            if pid_file.exists() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        input2.send(StreamInput::SpawnKill(SpawnSignal::Kill)).unwrap();
        let mut killed_exit = None;
        while let Ok(Some(ev)) = tokio::time::timeout(Duration::from_secs(3), rx2.recv()).await {
            if let StreamEvent::SpawnExit { timed_out, .. } = ev {
                killed_exit = Some(timed_out);
                break;
            }
        }
        assert_eq!(killed_exit, Some(false));
        if let Ok(raw) = fs::read_to_string(&pid_file) {
            let pid = raw.trim();
            if !pid.is_empty() {
                tokio::time::sleep(Duration::from_millis(50)).await;
                assert!(!Path::new(&format!("/proc/{pid}")).exists(), "grandchild {pid} leaked after kill");
            }
        }
        task2.abort();
        let _ = fs::remove_dir_all(&dir);
    }
}
