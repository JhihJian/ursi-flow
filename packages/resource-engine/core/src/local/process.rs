//! 进程类操作：一次性命令与交互终端。参数是工作目录，不做根内校验。

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::process::Stdio;
use std::sync::OnceLock;
use std::time::Duration;

use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{mpsc, Semaphore};
use tokio::time::timeout;

#[cfg(unix)]
use std::os::unix::io::{FromRawFd, RawFd};

use crate::error::{ResourceError, Result};
use crate::path_guard::resolve_cwd;
use crate::types::{ExecOutput, SpawnSignal, StreamEvent, StreamInput};

const MAX_EXEC_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_CONCURRENT_EXEC: usize = 16;
/// PTY 写入积压上限：对端停止读取（Ctrl-S / SIGSTOP）时最多攒这么多字节，超出丢弃并上报。
const MAX_PENDING_PTY_WRITE_BYTES: usize = 16 * 1024 * 1024;
/// PTY 写端 poll 超时：让写线程周期性检查取消，不永久卡在 poll 上。
const PTY_WRITE_POLL_TIMEOUT_MS: i32 = 200;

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
    let tx_exit = tx.clone();
    let tx_write = tx.clone();
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| ResourceError::io(500, format!("获取 PTY 读取端失败：{e}")))?;
    std::thread::spawn(move || {
        let code = child
            .wait()
            .ok()
            .map(|status| status.exit_code() as i32);
        let _ = tx_exit.send(StreamEvent::PtyExit(code));
    });

    // 写端设为非阻塞：对端停止读取（Ctrl-S / SIGSTOP）时 write 返回 WouldBlock 而不是
    // 把线程冻住，后续输入与 resize 才能继续被处理。resize 是 ioctl，不会阻塞，留在异步任务里。
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| ResourceError::io(500, format!("获取 PTY 写入端失败：{e}")))?;
    // master、读端、写端是同一个打开文件描述的三份 dup，O_NONBLOCK 对三者同时生效：
    // 写端靠它在积压时返回 WouldBlock，读端因此必须用 poll 等数据而不是空转。
    // poll 用的 fd 单独 dup 一份交给写线程持有：master 本体归异步任务，任务被 abort 时
    // 它会先于线程关掉，复用它的 fd 号会 poll 到别的文件上。
    let pty_fd = pair
        .master
        .as_raw_fd()
        .ok_or_else(|| ResourceError::io(500, "PTY 不支持获取原始文件描述符"))?;
    set_nonblocking(pty_fd).map_err(|e| ResourceError::io(500, format!("设置 PTY 非阻塞失败：{e}")))?;
    let poll_fd_read = dup_cloexec(pty_fd).map_err(|e| ResourceError::io(500, format!("复制 PTY 描述符失败：{e}")))?;
    let poll_fd_write = dup_cloexec(pty_fd).map_err(|e| ResourceError::io(500, format!("复制 PTY 描述符失败：{e}")))?;
    std::thread::spawn(move || pty_read_loop(reader, poll_fd_read, tx_read));

    let (input_tx, mut input_rx) = mpsc::unbounded_channel::<StreamInput>();
    let master = pair.master;
    let handle = tokio::spawn(async move {
        let (writes_tx, writes_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let (notify_rd, mut notify_wr) = notify_pipe().expect("创建 PTY 写线程唤醒管道");
        let writer = std::thread::spawn(move || {
            // 写线程最后退出，由它持有 poll fd 与 killer：读线程只借用 fd，不负责关。
            pty_write_loop(poll_fd_write, writer, writes_rx, notify_rd, tx_write);
            unsafe { libc::close(poll_fd_write) };
            // 写线程只在 PTY 关闭或输入端断开时退出，两种情况都该结束子进程。
            let _ = killer.kill();
        });
        while let Some(msg) = input_rx.recv().await {
            match msg {
                StreamInput::PtyWrite(data) => {
                    if writes_tx.send(data).is_err() {
                        break;
                    }
                    let _ = notify_wr.write_all(&[1]);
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
        drop(writes_tx);
        drop(notify_wr);
        let _ = writer.join();
    });
    Ok((input_tx, handle))
}

/// PTY 读线程：master 已是非阻塞，用 poll 等到可读再读，读到 EOF 或出错即结束。
fn pty_read_loop<R: Read>(mut reader: R, poll_fd: RawFd, tx: mpsc::UnboundedSender<StreamEvent>) {
    let mut pollfd = libc::pollfd { fd: poll_fd, events: libc::POLLIN, revents: 0 };
    pty_read_polling(&mut reader, &mut pollfd, &tx);
    // SAFETY: poll_fd 是本线程独占的 dup 描述符。
    unsafe { libc::close(poll_fd) };
}

fn pty_read_polling<R: Read>(
    reader: &mut R,
    pollfd: &mut libc::pollfd,
    tx: &mpsc::UnboundedSender<StreamEvent>,
) {
    let mut buf = [0u8; 8192];
    loop {
        pollfd.revents = 0;
        // SAFETY: pollfd 是本线程栈上的有效对象。
        let ready = unsafe { libc::poll(pollfd, 1, -1) };
        if ready < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if pollfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 && pollfd.revents & libc::POLLIN == 0 {
            break;
        }
        loop {
            match reader.read(&mut buf) {
                Ok(0) => return,
                Ok(n) => {
                    if tx.send(StreamEvent::PtyData(buf[..n].to_vec())).is_err() {
                        return;
                    }
                }
                Err(ref err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(ref err) if err.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(_) => return,
            }
        }
    }
}

fn set_nonblocking(fd: RawFd) -> std::io::Result<()> {
    // SAFETY: fd 是刚从 PTY master 复制出来、本进程独占的描述符。
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFL);
        if flags < 0 {
            return Err(std::io::Error::last_os_error());
        }
        if libc::fcntl(fd, libc::F_SETFL, flags | libc::O_NONBLOCK) < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

/// `O_CLOEXEC` 管道：异步任务每送一块输入就写一个字节，写线程靠它在 poll 里醒来。
/// macOS 没有 pipe2，统一用 pipe 再补 CLOEXEC。
fn notify_pipe() -> std::io::Result<(RawFd, std::fs::File)> {
    // SAFETY: pipe 成功时两个 fd 都归本进程所有，失败时返回 -1。
    unsafe {
        let mut fds = [0 as libc::c_int; 2];
        if libc::pipe(fds.as_mut_ptr()) != 0 {
            return Err(std::io::Error::last_os_error());
        }
        for fd in fds {
            let flags = libc::fcntl(fd, libc::F_GETFD);
            if flags < 0 || libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
                let err = std::io::Error::last_os_error();
                libc::close(fds[0]);
                libc::close(fds[1]);
                return Err(err);
            }
        }
        let notify_wr = std::fs::File::from_raw_fd(fds[1]);
        Ok((fds[0], notify_wr))
    }
}

/// `dup` 并补 `FD_CLOEXEC`：给 poll 用的描述符不能漏进子进程。
fn dup_cloexec(fd: RawFd) -> std::io::Result<RawFd> {
    // SAFETY: fd 是本进程持有的 PTY 描述符；dup 成功时返回的新描述符归调用方。
    unsafe {
        let new_fd = libc::dup(fd);
        if new_fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let flags = libc::fcntl(new_fd, libc::F_GETFD);
        if flags < 0 || libc::fcntl(new_fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
            let err = std::io::Error::last_os_error();
            libc::close(new_fd);
            return Err(err);
        }
        Ok(new_fd)
    }
}

/// PTY 写线程：有积压就写，写不完 poll 等 PTY 可写；没积压就 poll 等唤醒管道。
/// 积压超过 `MAX_PENDING_PTY_WRITE_BYTES` 时丢弃新到的块并上报错误，不无限吃内存。
fn pty_write_loop<W: Write>(
    poll_fd: RawFd,
    writer: W,
    inputs: std::sync::mpsc::Receiver<Vec<u8>>,
    notify_rd: RawFd,
    tx: mpsc::UnboundedSender<StreamEvent>,
) {
    pty_write_loop_inner(poll_fd, writer, inputs, notify_rd, &tx);
    // SAFETY: notify_rd 是本线程独占的唤醒管道读端。
    unsafe { libc::close(notify_rd) };
}

fn pty_write_loop_inner<W: Write>(
    poll_fd: RawFd,
    mut writer: W,
    inputs: std::sync::mpsc::Receiver<Vec<u8>>,
    notify_rd: RawFd,
    tx: &mpsc::UnboundedSender<StreamEvent>,
) {
    let mut queue: VecDeque<Vec<u8>> = VecDeque::new();
    let mut queued_bytes = 0usize;
    let mut overflowed = false;
    let mut sender_closed = false;
    let mut notify_buf = [0u8; 64];
    let mut pollfds = [
        libc::pollfd { fd: notify_rd, events: libc::POLLIN, revents: 0 },
        libc::pollfd { fd: poll_fd, events: 0, revents: 0 },
    ];

    loop {
        // 把 channel 里能拿到的输入全部倒进队列。
        loop {
            let item = match inputs.try_recv() {
                Ok(v) => Some(v),
                Err(std::sync::mpsc::TryRecvError::Empty) => None,
                Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                    sender_closed = true;
                    None
                }
            };
            let Some(data) = item else { break };
            if queued_bytes.saturating_add(data.len()) > MAX_PENDING_PTY_WRITE_BYTES {
                if !overflowed {
                    overflowed = true;
                    let _ = tx.send(StreamEvent::Error("PTY 写入积压超限，已丢弃输入".to_string()));
                }
                continue;
            }
            queue.push_back(data);
            queued_bytes = queued_bytes.saturating_add(queue.back().map_or(0, |d| d.len()));
        }
        if queue.is_empty() && sender_closed {
            break;
        }
        // 有积压时关心 PTY 是否可写，否则只等新输入。
        pollfds[1].events = if queue.is_empty() { 0 } else { libc::POLLOUT };
        // SAFETY: pollfds 与 notify_buf 都是本线程栈上的有效对象。
        let ready = unsafe { libc::poll(pollfds.as_mut_ptr(), pollfds.len() as libc::nfds_t, PTY_WRITE_POLL_TIMEOUT_MS) };
        if ready < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            break;
        }
        if pollfds[0].revents & libc::POLLIN != 0 {
            // 读空唤醒管道，让下一次 poll 能重新等到。
            let _ = unsafe { libc::read(notify_rd, notify_buf.as_mut_ptr() as *mut _, notify_buf.len()) };
        }
        if pollfds[1].revents & (libc::POLLERR | libc::POLLHUP | libc::POLLNVAL) != 0 {
            break;
        }
        if pollfds[1].revents & libc::POLLOUT == 0 {
            continue;
        }
        while let Some(front) = queue.front_mut() {
            match writer.write(front.as_slice()) {
                Ok(0) => {
                    let _ = tx.send(StreamEvent::Error("PTY 写入返回 0 字节".to_string()));
                    return;
                }
                Ok(n) => {
                    queued_bytes = queued_bytes.saturating_sub(n);
                    if n >= front.len() {
                        queue.pop_front();
                    } else {
                        front.drain(..n);
                    }
                    if queued_bytes <= MAX_PENDING_PTY_WRITE_BYTES / 2 {
                        overflowed = false;
                    }
                }
                Err(ref err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(ref err) if err.kind() == std::io::ErrorKind::WouldBlock => break,
                Err(err) => {
                    let _ = tx.send(StreamEvent::Error(format!("PTY 写入失败：{err}")));
                    return;
                }
            }
        }
    }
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

    /// 对端停止读取时（这里是 SIGSTOP），PTY 写端会写满。写线程不能被冻住：
    /// resize 必须照常生效，恢复后积压要能继续写完，进程正常退出。
    ///
    /// Linux 的 tty 输入队列只有约 12 KiB，写满后 write 返回 WouldBlock，真正形成积压；
    /// macOS 输入队列满后直接丢弃并响铃（IMAXBEL），不会积压。积压断言只在 Linux 上做。
    ///
    /// tty 是规范模式，一行超过 4095 字节时 Linux 与 macOS 都会丢弃超出部分，
    /// 所以积压按短行灌，每行都带换行。
    #[cfg(unix)]
    #[tokio::test]
    async fn open_pty_write_backlog_does_not_block_resize() {
        let dir = std::env::temp_dir().join(format!("ursi-pty-stall-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let (tx, mut rx) = mpsc::unbounded_channel();
        // 子进程先打印自己的 pid，然后停住不读；SIGCONT 后读掉积压再打印尺寸与收尾标记。
        // 不读到 EOF：PTY 写端不能提前关，否则流就取消了。
        // Linux 积压全部保留在内核与写线程队列里，head 应恰好读到 64 KiB；
        // macOS 输入队列满后丢弃新到字节，读一行即止，不要求字节数。
        let (script, backlog) = if cfg!(target_os = "linux") {
            ("echo PID:$$; kill -STOP $$; head -c 65536 | wc -c; echo SIZE:$(stty size); echo DONE".to_string(), {
                let line = [b'x'; 63].to_vec();
                let mut v = Vec::with_capacity(64 * 1024);
                while v.len() < 64 * 1024 {
                    v.extend_from_slice(&line);
                    v.push(b'\n');
                }
                v.truncate(64 * 1024);
                v
            })
        } else {
            ("echo PID:$$; kill -STOP $$; IFS= read -r line; echo SIZE:$(stty size); echo DONE".to_string(), {
                let line = [b'x'; 63].to_vec();
                let mut v = Vec::with_capacity(64 * 1024);
                while v.len() < 64 * 1024 {
                    v.extend_from_slice(&line);
                    v.push(b'\n');
                }
                v
            })
        };
        let (input, task) = open_pty(dir.to_str().unwrap(), "sh", &["-c".to_string(), script], 80, 24, &[], tx).unwrap();

        let mut out = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(3);
        let mut pid = None;
        while pid.is_none() && tokio::time::Instant::now() < deadline {
            if let Ok(Some(StreamEvent::PtyData(b))) = tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                out.extend_from_slice(&b);
                let text = String::from_utf8_lossy(&out);
                if let Some(line) = text.lines().find(|l| l.starts_with("PID:")) {
                    pid = line[4..].trim().parse::<i32>().ok();
                }
            }
        }
        let pid = pid.expect("应收到子进程 pid");

        // 灌满 PTY 缓冲区：Linux 上 64 KiB 远超 tty 输入队列，写端必然写满。
        input.send(StreamInput::PtyWrite(backlog)).unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        // 写端卡住时 resize 必须立刻生效，不能排在积压后面：由子进程恢复后读 stty 验证。
        input.send(StreamInput::PtyResize { cols: 120, rows: 40 }).unwrap();
        unsafe {
            libc::kill(pid, libc::SIGCONT);
        }

        // 等子进程自己退出：不能先 drop input，那会取消流并 kill 子进程。
        let mut code = None;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while code.is_none() && tokio::time::Instant::now() < deadline {
            match tokio::time::timeout(Duration::from_millis(500), rx.recv()).await {
                Ok(Some(StreamEvent::PtyData(b))) => out.extend_from_slice(&b),
                Ok(Some(StreamEvent::PtyExit(c))) => code = Some(c),
                Ok(Some(StreamEvent::Error(e))) => panic!("unexpected pty error: {e}"),
                Ok(Some(_)) => {}
                Ok(None) | Err(_) => break,
            }
        }
        drop(input);
        let text = String::from_utf8_lossy(&out);
        assert!(text.contains("SIZE:40 120"), "resize 应在写积压时生效，实际输出：{text:?}");
        assert!(text.contains("DONE"), "子进程应正常走完脚本，实际输出：{text:?}");
        assert_eq!(code, Some(Some(0)), "子进程应正常退出");
        if cfg!(target_os = "linux") {
            // Linux 上 64 KiB 全部经积压写完，head 应恰好读到 64 KiB。
            assert!(text.contains("65536"), "积压应完整写完，实际输出：{text:?}");
        }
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
