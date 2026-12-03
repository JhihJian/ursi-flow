use std::collections::{HashMap, HashSet};
use std::process::Stdio;

use anyhow::{anyhow, Context, Result};
use bytes::Bytes;
use portable_pty::{native_pty_system, CommandBuilder, PtySize};
use serde::Deserialize;
use tokio::process::Command;
use tokio::select;
use tokio::sync::mpsc;

use crate::models::{TmuxPiSession, TmuxSession, TmuxWindow};

/// 连接超时：不可达时 ssh 自身也会退出，这里兜底防悬挂。
pub const CONNECT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(15);
/// ssh 输出转发通道容量。
pub const EVENT_CAPACITY: usize = 32;
/// WS 输入通道容量。
pub const INPUT_CAPACITY: usize = 32;
/// 单条 WS 输入消息的 JSON 字节上限，超出视为异常客户端。
pub const WS_TEXT_LIMIT_BYTES: usize = 64 * 1024;
/// PTY 尺寸上限，与前端一致。
const MAX_COLS: u32 = 500;
const MAX_ROWS: u32 = 500;
/// 默认 tmux 会话名：远端有 tmux 时 attach 的固定会话。
pub const DEFAULT_TMUX_SESSION: &str = "ssh-main";

/// tmux 会话名白名单：ASCII 字母数字下划线连字符，1-64 字符。
/// 拒绝一切其他字符，杜绝拼进远端命令的注入面。
pub fn valid_tmux_session(name: &str) -> bool {
    (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// 终端初始目录长度上限（字节）。远端 PATH_MAX 常见 4096，更长的路径在远端也用不了。
pub const MAX_CWD_BYTES: usize = 4096;

/// 终端初始目录校验：必须是设备内绝对路径。
///
/// 不像会话名那样走字符白名单：路径里合法出现的字符太多（空格、中文、`$`、`"` 等都要放行），
/// 所以走黑名单：拒绝 NUL、换行，以及无法在 POSIX 单引号里原样表达的 `'` 与 `\`。
/// 拼进远端脚本时仍经 [`shell_quote`] 转义，作为校验之外的第二道防线。
pub fn valid_cwd(cwd: &str) -> bool {
    cwd.starts_with('/')
        && cwd.len() <= MAX_CWD_BYTES
        && !cwd
            .chars()
            .any(|c| c == '\0' || c == '\n' || c == '\\' || c == '\'')
}

/// 把任意字符串包成 POSIX sh 单引号字面量：内部的 `'` 换成 `'\''`（关闭引号、转义引号、重开引号）。
/// 入参已经过 [`valid_cwd`] 校验，正常不会含单引号；转义保留为纵深防御。
fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', r"'\''"))
}

/// 泵任务发给 WS 任务的事件。Data 走 binary 帧，其余转 JSON 文本帧。
#[derive(Debug)]
pub enum WsEvent {
    /// 终端输出字节流，原样下发。
    Data(Bytes),
    /// 会话建立或运行失败，message 面向用户展示。
    Error { message: String },
    /// ssh 子进程退出，前端据此把终端标记为已结束。
    Closed { message: String },
}

/// WS 发来的控制消息。
#[derive(Debug)]
pub enum ControlMessage {
    Input(String),
    Resize { cols: u32, rows: u32 },
}

/// 终端用参数：`-tt` 强制分配远端 PTY。
/// `StrictHostKeyChecking=accept-new` 首连自动接受主机密钥。
/// 不加 `-q`：连接失败等诊断信息必须原样透传到终端。
///
/// `base` 是 fs-web 给出的设备 ssh 参数（已去掉首词 `ssh` 与 `-t`/`-tt`）。
fn terminal_ssh_args(base: &[String], remote_script: &str) -> Vec<String> {
    let mut args = base.to_vec();
    args.push("-tt".into());
    args.push("-o".into());
    args.push("StrictHostKeyChecking=accept-new".into());
    args.push(remote_script.into());
    args
}

/// 批量执行用参数：不分配 PTY，stdin/stdout 为普通管道。
/// `BatchMode=yes`：批量调用没人能回答密码提示，让认证立即失败而不阻塞整个采样轮。
pub fn batch_ssh_args(base: &[String], remote_script: &str) -> Vec<String> {
    let mut args = base.to_vec();
    args.push("-o".into());
    args.push("BatchMode=yes".into());
    args.push("-o".into());
    args.push("StrictHostKeyChecking=accept-new".into());
    args.push(remote_script.into());
    args
}

/// 终端任务：在本地 PTY 中启动 ssh 子进程、泵数据。
/// 建立或运行失败经 event_tx 发 Error；子进程退出发 Closed。
/// 随调用方（WS 循环）取消而结束，PTY 与子进程随之释放。
/// `cwd` 是远端初始目录（设备内绝对路径），调用方必须先过 [`valid_cwd`]。
pub async fn run_terminal(
    base: Vec<String>,
    tmux_session: Option<String>,
    cwd: Option<String>,
    cols: u32,
    rows: u32,
    mut input_rx: mpsc::Receiver<ControlMessage>,
    event_tx: mpsc::Sender<WsEvent>,
) {
    if let Err(error) =
        run_terminal_inner(&base, tmux_session, cwd, cols, rows, &mut input_rx, &event_tx).await
    {
        let _ = event_tx
            .send(WsEvent::Error {
                message: format!("{error:#}"),
            })
            .await;
    }
}

/// 无 tmux 时的回退提示：终端内黄色两行，说明已回退与各平台安装命令。
const NO_TMUX_NOTICE: &str = r"printf '\033[33m[tmux-web] 远端未安装 tmux，已回退普通 shell，断开后会话不保留。\n[tmux-web] 安装 tmux：Debian/Ubuntu 执行 sudo apt install tmux，Fedora/RHEL 执行 sudo dnf install tmux，macOS 执行 brew install tmux\033[0m\n'";

/// 拼出远端一行启动命令（经 `ssh <args> '<script>'` 交给远端登录 shell 执行）。
///
/// 先扩 PATH（macOS 非交互会话不含 Homebrew 目录）。tmux 可用则接入指定会话，否则回退
/// 普通 shell 并给出安装指引。POSIX sh 兼容，不依赖 bash。
///
/// - 不带 `cwd`：`tmux new -A -s <name>`，会话不存在则新建、存在则 attach，cwd 由 tmux 自己决定。
/// - 带 `cwd`：`-c` 只在 tmux **新建会话**时生效，会话已存在时会被静默忽略，所以先
///   `has-session` 分流：不存在则 `new -A -s -c`；存在则在会话里 `new-window -c` 开一个
///   落在该目录的新 window 再 attach（`new-window` 不带 `-d` 会顺带选中它）。
///   这样「按目录打开终端」无论会话是否已存在，用户看到的都是一个停在该目录的 shell。
///
/// 会话名已过白名单；cwd 经 [`valid_cwd`] 校验后由 [`shell_quote`] 转义。
fn remote_terminal_script(name: &str, cwd: Option<&str>) -> String {
    let Some(cwd) = cwd else {
        return format!(
            r"{TMUX_PATH_PREFIX}command -v tmux >/dev/null 2>&1 && tmux -u new -A -s '{name}' || {{ {NO_TMUX_NOTICE}; exec $SHELL; }}",
        );
    };
    let cwd = shell_quote(cwd);
    format!(
        r"{TMUX_PATH_PREFIX}if command -v tmux >/dev/null 2>&1; then if tmux -u has-session -t '{name}' 2>/dev/null; then tmux -u new-window -t '{name}:' -c {cwd} && tmux -u attach -t '{name}'; else tmux -u new -A -s '{name}' -c {cwd}; fi; else {NO_TMUX_NOTICE}; cd {cwd} 2>/dev/null; exec $SHELL; fi",
    )
}

fn has_utf8_locale(locale: &str) -> bool {
    let lower = locale.to_ascii_lowercase();
    lower.contains("utf-8") || lower.contains("utf8")
}

/// 构造 PTY 环境变量覆盖项：确保 TERM/COLORTERM 正确，并在守护进程 / 非交互环境
/// 缺失 UTF-8 locale 时兜底补上 en_US.UTF-8。
fn pty_env_overrides(
    lc_all: Option<&str>,
    lc_ctype: Option<&str>,
    lang: Option<&str>,
) -> Vec<(&'static str, &'static str)> {
    let mut envs = vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor")];
    let locale = lc_all
        .filter(|s| !s.is_empty())
        .or_else(|| lc_ctype.filter(|s| !s.is_empty()))
        .or_else(|| lang.filter(|s| !s.is_empty()))
        .unwrap_or("");
    if !has_utf8_locale(locale) {
        envs.push(("LANG", "en_US.UTF-8"));
        envs.push(("LC_CTYPE", "en_US.UTF-8"));
    }
    envs
}

async fn run_terminal_inner(
    base: &[String],
    tmux_session: Option<String>,
    cwd: Option<String>,
    cols: u32,
    rows: u32,
    input_rx: &mut mpsc::Receiver<ControlMessage>,
    event_tx: &mpsc::Sender<WsEvent>,
) -> Result<()> {
    let name = tmux_session.unwrap_or_else(|| DEFAULT_TMUX_SESSION.to_string());
    let remote_script = remote_terminal_script(&name, cwd.as_deref());
    let args = terminal_ssh_args(base, &remote_script);

    // portable-pty：分配本地 PTY（初始尺寸即终端面板尺寸）并在其中启动 ssh。
    // ssh -tt 要求 stdin 是终端，PTY 由这里提供。
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.min(MAX_ROWS) as u16,
            cols: cols.min(MAX_COLS) as u16,
            pixel_width: 0,
            pixel_height: 0,
        })
        .context("分配 PTY 失败")?;

    let mut cmd = CommandBuilder::new("ssh");
    cmd.args(&args);
    // 远端 shell 与 tmux 依赖正确的终端类型与 UTF-8 locale；服务进程常无 TERM/LANG（nohup/launchd），显式兜底。
    for (k, v) in pty_env_overrides(
        std::env::var("LC_ALL").ok().as_deref(),
        std::env::var("LC_CTYPE").ok().as_deref(),
        std::env::var("LANG").ok().as_deref(),
    ) {
        cmd.env(k, v);
    }
    let mut child = pair
        .slave
        .spawn_command(cmd)
        .context("启动 ssh 子进程失败：需要本机安装 ssh")?;
    drop(pair.slave); // 主端持有即可，从端关闭避免占用。

    // portable-pty 返回阻塞式 std IO，读端交给阻塞线程桥接为通道。
    // master 需要 resize，包进 Mutex 以满足跨 await 的 Send 约束；resize 不跨 await 持锁。
    let reader = pair.master.try_clone_reader().context("克隆 PTY 读端失败")?;
    let mut writer = pair.master.take_writer().context("取 PTY 写端失败")?;
    let master = std::sync::Arc::new(std::sync::Mutex::new(pair.master));

    let (out_tx, mut out_rx) = mpsc::channel::<Vec<u8>>(32);
    // 阻塞读线程：PTY 输出 → tokio 通道；WS 关闭时 out_tx 发送失败，线程退出。
    std::thread::spawn(move || {
        let mut reader = reader;
        let mut buf = [0u8; 64 * 1024];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if out_tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let result = pump(&mut child, &mut writer, &master, &mut out_rx, input_rx, event_tx).await;
    // WS 断开时杀掉 ssh 子进程；远端 tmux 会话不受影响。
    let _ = child.kill();
    let _ = child.wait();
    match result {
        Ok(message) => {
            let _ = event_tx.send(WsEvent::Closed { message }).await;
            Ok(())
        }
        Err(error) => Err(error),
    }
}

/// 数据泵：本地 PTY 与 WS 之间的双向转发。
/// 输出经读线程桥接的 tokio 通道，与 WS 输入在 select 中对等竞争。
async fn pump(
    child: &mut Box<dyn portable_pty::Child + Send + Sync>,
    writer: &mut Box<dyn std::io::Write + Send>,
    master: &std::sync::Arc<std::sync::Mutex<Box<dyn portable_pty::MasterPty + Send>>>,
    out_rx: &mut mpsc::Receiver<Vec<u8>>,
    input_rx: &mut mpsc::Receiver<ControlMessage>,
    event_tx: &mpsc::Sender<WsEvent>,
) -> Result<String> {
    loop {
        select! {
            data = out_rx.recv() => {
                match data {
                    Some(bytes) => {
                        event_tx
                            .send(WsEvent::Data(Bytes::from(bytes)))
                            .await
                            .map_err(|_| anyhow!("WS 已关闭"))?;
                    }
                    // PTY EOF：子进程必然已退出（读端读到 EIO）。等一下再收尾，避免丢尾部输出。
                    None => {
                        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                        if child.try_wait()?.is_some() {
                            while let Ok(data) = out_rx.try_recv() {
                                event_tx
                                    .send(WsEvent::Data(Bytes::from(data)))
                                    .await
                                    .map_err(|_| anyhow!("WS 已关闭"))?;
                            }
                            let status = child.wait();
                            let code = status.ok().map(|s| s.exit_code()).unwrap_or(1u32);
                            return Ok(format!("ssh 已退出，exit code {code}"));
                        }
                    }
                }
            }
            control = input_rx.recv() => {
                match control {
                    Some(ControlMessage::Input(data)) => {
                        writer
                            .write_all(data.into_bytes().as_slice())
                            .context("PTY 写入失败")?;
                        writer.flush().context("PTY flush 失败")?;
                    }
                    Some(ControlMessage::Resize { cols, rows }) => {
                        let _ = master
                            .lock()
                            .map(|m| {
                                m.resize(PtySize {
                                    rows: rows.min(MAX_ROWS) as u16,
                                    cols: cols.min(MAX_COLS) as u16,
                                    pixel_width: 0,
                                    pixel_height: 0,
                                })
                            });
                    }
                    None => return Ok("WS 输入通道已关闭".into()),
                }
            }
        }
    }
}

/// 在远端执行一条命令，收集 stdout、stderr 与退出码。
/// stderr 用于区分「ssh 自己连不上」与「远端命令退出码异常」，只报退出码会让排查走错方向。
async fn exec_collect(base: &[String], remote_script: &str) -> Result<(String, String, i32)> {
    // tmux ls 无交互输出，不需要 PTY，直接 ssh 批量执行。
    let args = batch_ssh_args(base, remote_script);
    let output = tokio::time::timeout(
        CONNECT_TIMEOUT,
        Command::new("ssh")
            .args(&args)
            .stdin(Stdio::null())
            .stderr(Stdio::piped())
            // 超时分支会丢掉 future，不杀子进程会在超时后留下悬挂的 ssh。
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| anyhow!("连接超时"))?
    .context("启动 ssh 子进程失败")?;
    let code = output.status.code().unwrap_or(-1);
    Ok((
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
        code,
    ))
}

/// 移除远端 tmux 会话（`tmux kill-session -t <name>`）。
/// 名称必须先过白名单：远端脚本用单引号拼接，白名单外的字符一律拒绝。
pub async fn kill_tmux_session(base: &[String], name: &str) -> Result<()> {
    if !valid_tmux_session(name) {
        return Err(anyhow!("非法 tmux 会话名：{name}"));
    }
    let script = format!("{TMUX_PATH_PREFIX}tmux kill-session -t '{name}'");
    let (_out, err, code) = exec_collect(base, &script).await?;
    let detail = err.trim();
    match code {
        0 => Ok(()),
        // 255 是 ssh 自身的失败（不可达、认证失败），原样返回它的 stderr。
        255 => Err(anyhow!(if detail.is_empty() {
            "ssh 连接失败（exit 255）".to_string()
        } else {
            format!("ssh 连接失败：{detail}")
        })),
        _ => Err(anyhow!(if detail.is_empty() {
            format!("移除 tmux 会话失败（exit {code}）")
        } else {
            format!("移除 tmux 会话失败：{detail}")
        })),
    }
}

/// window 名称白名单：与会话名同规则（ASCII 字母数字下划线连字符，1-64）。
/// 空串合法：表示不重命名，tmux 默认以当前程序命名。
fn valid_tmux_window_name(name: &str) -> bool {
    name.is_empty() || valid_tmux_session(name)
}

const PI_HEARTBEAT_STALE_MS: u64 = 60_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HeartbeatRecord {
    session_id: String,
    session_file: Option<String>,
    parent_session_file: Option<String>,
    tmux_pane: Option<String>,
    status: Option<String>,
    model: Option<String>,
    name: Option<String>,
    pid: Option<u64>,
    updated_at: Option<u64>,
}

fn pick_pi_sessions_by_pane(
    beats: Vec<HeartbeatRecord>,
    alive_pids: &HashSet<u64>,
    remote_now_ms: Option<u64>,
) -> HashMap<String, TmuxPiSession> {
    let mut grouped: HashMap<String, Vec<HeartbeatRecord>> = HashMap::new();
    for beat in beats {
        let Some(pane) = beat.tmux_pane.as_deref().map(str::trim).filter(|p| p.starts_with('%')) else {
            continue;
        };
        if let (Some(now_ms), Some(updated_at)) = (remote_now_ms, beat.updated_at) {
            if now_ms.saturating_sub(updated_at) > PI_HEARTBEAT_STALE_MS {
                continue;
            }
        }
        if !alive_pids.is_empty() {
            if let Some(pid) = beat.pid {
                if !alive_pids.contains(&pid) {
                    continue;
                }
            }
        }
        grouped.entry(pane.to_string()).or_default().push(beat);
    }

    let mut matched = HashMap::new();
    for (pane, mut list) in grouped {
        // 同一窗格内若有主会话与 subagent 共存，优先主会话（无 parentSessionFile），其次运行中与最新心跳。
        list.sort_by(|left, right| {
            let left_root = left.parent_session_file.is_none();
            let right_root = right.parent_session_file.is_none();
            let left_running = left.status.as_deref() == Some("running");
            let right_running = right.status.as_deref() == Some("running");
            right_root
                .cmp(&left_root)
                .then_with(|| right_running.cmp(&left_running))
                .then_with(|| right.updated_at.unwrap_or(0).cmp(&left.updated_at.unwrap_or(0)))
        });
        let subagents = list
            .iter()
            .filter(|item| item.parent_session_file.is_some())
            .count() as u32;
        if let Some(primary) = list.into_iter().next() {
            matched.insert(
                pane,
                TmuxPiSession {
                    session_id: primary.session_id,
                    session_file: primary.session_file.filter(|s| !s.is_empty()),
                    status: primary.status.filter(|s| !s.is_empty()),
                    model: primary.model.filter(|s| !s.is_empty()),
                    name: primary.name.filter(|s| !s.is_empty()),
                    subagents,
                },
            );
        }
    }
    matched
}

/// 解析 `tmux list-windows -F '#{window_index}|#{window_name}|#{window_active}|#{window_panes}|#{pane_current_path}|#{pane_id}'`
/// 及随附的远端 Pi 心跳块。
fn parse_tmux_windows(out: &str) -> Vec<TmuxWindow> {
    enum Section {
        Windows,
        Pids,
        Beat,
    }

    let mut section = Section::Windows;
    let mut windows = Vec::new();
    let mut remote_now_ms: Option<u64> = None;
    let mut alive_pids = HashSet::new();
    let mut beat_buf = String::new();
    let mut beats = Vec::new();

    for line in out.lines() {
        let trimmed = line.trim();
        if let Some(secs) = trimmed.strip_prefix("__pi_meta__") {
            if let Ok(sec) = secs.parse::<u64>() {
                if sec > 0 {
                    remote_now_ms = Some(sec.saturating_mul(1000));
                }
            }
            continue;
        }
        if trimmed == "__pi_pids__" {
            section = Section::Pids;
            continue;
        }
        if trimmed == "__pi_pids_end__" {
            section = Section::Windows;
            continue;
        }
        if trimmed == "__pi_beat__" {
            section = Section::Beat;
            beat_buf.clear();
            continue;
        }
        if trimmed == "__pi_beat_end__" {
            if let Ok(record) = serde_json::from_str::<HeartbeatRecord>(&beat_buf) {
                beats.push(record);
            }
            beat_buf.clear();
            section = Section::Windows;
            continue;
        }

        match section {
            Section::Pids => {
                if let Ok(pid) = trimmed.parse::<u64>() {
                    alive_pids.insert(pid);
                }
            }
            Section::Beat => {
                if !beat_buf.is_empty() {
                    beat_buf.push('\n');
                }
                beat_buf.push_str(line);
            }
            Section::Windows => {
                let mut parts = line.splitn(6, '|');
                let Some(index) = parts.next().and_then(|s| s.parse().ok()) else {
                    continue;
                };
                let Some(name) = parts.next() else {
                    continue;
                };
                let Some(active) = parts.next() else {
                    continue;
                };
                let panes = parts.next().and_then(|s| s.parse().ok()).unwrap_or(1);
                let cwd = parts
                    .next()
                    .map(str::trim)
                    .filter(|path| path.starts_with('/'))
                    .map(str::to_string);
                let pane_id = parts
                    .next()
                    .map(str::trim)
                    .filter(|id| id.starts_with('%'))
                    .map(str::to_string);
                windows.push(TmuxWindow {
                    index,
                    name: name.to_string(),
                    active: active == "1",
                    panes,
                    cwd,
                    pane_id,
                    pi_session: None,
                });
            }
        }
    }

    if !beats.is_empty() {
        let mut by_pane = pick_pi_sessions_by_pane(beats, &alive_pids, remote_now_ms);
        for window in &mut windows {
            if let Some(pane_id) = window.pane_id.as_deref() {
                window.pi_session = by_pane.remove(pane_id);
            }
        }
    }

    windows
}

/// 列出一个 tmux 会话内的 window（终端内 tmux 状态栏里的「标签」）。
/// 远端没有 tmux 时返回 None（前端不渲染 window 条）。
pub async fn list_tmux_windows(
    base: &[String],
    session: &str,
) -> Result<Option<Vec<TmuxWindow>>> {
    if !valid_tmux_session(session) {
        return Err(anyhow!("非法 tmux 会话名：{session}"));
    }
    // 竖线分隔字段；window 名可能含空格但不含竖线。window_active 输出 0 或 1。
    // 若远端装有 pi-session-heartbeat，在同一条 ssh 调用里顺带读取 running-sessions 并按 pane_id 匹配。
    let script = format!(
        "{TMUX_PATH_PREFIX}if command -v tmux >/dev/null 2>&1; then if tmux list-windows -t '{session}' -F '#{{window_index}}|#{{window_name}}|#{{window_active}}|#{{window_panes}}|#{{pane_current_path}}|#{{pane_id}}' 2>/dev/null; then __pi_dir=\"${{PI_CODING_AGENT_DIR:-$HOME/.pi/agent}}/state/running-sessions\"; if [ -d \"$__pi_dir\" ]; then printf '__pi_meta__%s\\n' \"$(date +%s 2>/dev/null || echo 0)\"; printf '__pi_pids__\\n'; ps -axo pid= 2>/dev/null; printf '__pi_pids_end__\\n'; for __f in \"$__pi_dir\"/*.json; do [ -f \"$__f\" ] || continue; printf '__pi_beat__\\n'; cat \"$__f\" 2>/dev/null; printf '\\n__pi_beat_end__\\n'; done; fi; true; else exit $?; fi; else echo {NO_TMUX_MARKER}; fi"
    );
    let (out, err, code) = exec_collect(base, &script).await?;
    if out.lines().any(|line| line.trim() == NO_TMUX_MARKER) {
        return Ok(None);
    }
    match code {
        0 => Ok(Some(parse_tmux_windows(&out))),
        // 会话不存在、远端无 tmux server：视为无 window 可展示，不报错。
        1 => Ok(Some(Vec::new())),
        255 => {
            let detail = err.trim();
            Err(anyhow!(if detail.is_empty() {
                "ssh 连接失败（exit 255）".to_string()
            } else {
                format!("ssh 连接失败：{detail}")
            }))
        }
        code => {
            let detail = err.trim();
            Err(anyhow!(if detail.is_empty() {
                format!("tmux list-windows 异常退出：{code}")
            } else {
                format!("tmux list-windows 异常退出：{code}：{detail}")
            }))
        }
    }
}

/// window 操作的统一收尾：区分 ssh 失败（255）与 tmux 自身失败。
async fn window_op_result(code: i32, stderr: &str, action: &str) -> Result<()> {
    let detail = stderr.trim();
    match code {
        0 => Ok(()),
        255 => Err(anyhow!(if detail.is_empty() {
            "ssh 连接失败（exit 255）".to_string()
        } else {
            format!("ssh 连接失败：{detail}")
        })),
        _ => Err(anyhow!(if detail.is_empty() {
            format!("{action}失败（exit {code}）")
        } else {
            format!("{action}失败：{detail}")
        })),
    }
}

/// 切换会话的当前 window（`tmux select-window -t session:index`）。
/// 作用于远端 tmux server：正在 attach 的终端立即收到新画面。
pub async fn select_tmux_window(base: &[String], session: &str, index: u32) -> Result<()> {
    if !valid_tmux_session(session) {
        return Err(anyhow!("非法 tmux 会话名：{session}"));
    }
    let script = format!(
        "{TMUX_PATH_PREFIX}tmux select-window -t '{session}:{index}'"
    );
    let (_out, err, code) = exec_collect(base, &script).await?;
    window_op_result(code, &err, "切换 window").await
}

/// 新建 window（`tmux new-window -t session:`，PWD 取会话当前路径，名称可空）。
pub async fn new_tmux_window(base: &[String], session: &str, name: &str) -> Result<()> {
    if !valid_tmux_session(session) {
        return Err(anyhow!("非法 tmux 会话名：{session}"));
    }
    if !valid_tmux_window_name(name) {
        return Err(anyhow!("非法 window 名：{name}"));
    }
    let name_flag = if name.is_empty() {
        String::new()
    } else {
        format!(" -n '{name}'")
    };
    let script = format!(
        "{TMUX_PATH_PREFIX}tmux new-window{name_flag} -t '{session}:'"
    );
    let (_out, err, code) = exec_collect(base, &script).await?;
    window_op_result(code, &err, "新建 window").await
}

/// 关闭 window（`tmux kill-window -t session:index`），其中窗格与进程一并结束。
pub async fn kill_tmux_window(base: &[String], session: &str, index: u32) -> Result<()> {
    if !valid_tmux_session(session) {
        return Err(anyhow!("非法 tmux 会话名：{session}"));
    }
    let script = format!(
        "{TMUX_PATH_PREFIX}tmux kill-window -t '{session}:{index}'"
    );
    let (_out, err, code) = exec_collect(base, &script).await?;
    window_op_result(code, &err, "关闭 window").await
}

/// 远端无 tmux 时由脚本打印的标记。用显式探测替代「退出码 127」，
/// 避免不同远端 shell 在找不到命令时返回别的码被当成异常报错。
const NO_TMUX_MARKER: &str = "__ssh_web_no_tmux__";

/// 远端 tmux 脚本前置的 PATH 扩展：macOS sshd 对非交互会话只提供系统默认
/// PATH（/usr/bin:/bin:/usr/sbin:/sbin），Homebrew 装的 tmux 在
/// /opt/homebrew/bin（Apple Silicon）或 /usr/local/bin（Intel），
/// 不扩 PATH 会被误判为未安装。前缀对 Linux 无害。
const TMUX_PATH_PREFIX: &str = r#"PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"; "#;

/// 列出远端 tmux 会话。远端没有 tmux 时返回 None（前端据此展示安装指引）。
/// tmux 无会话（exit 1）是正常空态。
pub async fn list_tmux_sessions(base: &[String]) -> Result<Option<Vec<TmuxSession>>> {
    // tmux 的 -F 格式串不解析 \t 转义（输出字面反斜杠），用竖线做字段分隔。
    // 竖线不在会话名白名单里，不会冲突。tmux 缺失由 else 分支显式标记，
    // 不依赖 command -v 失败时的退出码。
    let script = format!(
        "{TMUX_PATH_PREFIX}if command -v tmux >/dev/null 2>&1; then tmux ls -F '#{{session_name}}|#{{session_attached}}|#{{session_created}}' 2>/dev/null; else echo {NO_TMUX_MARKER}; fi",
    );
    let (out, err, code) = exec_collect(base, &script).await?;
    if out.lines().any(|line| line.trim() == NO_TMUX_MARKER) {
        return Ok(None);
    }
    match code {
        0 => {
            let sessions = out
                .lines()
                .filter_map(|line| {
                    let mut parts = line.splitn(3, '|');
                    Some(TmuxSession {
                        name: parts.next()?.to_string(),
                        attached: parts.next()?.parse().unwrap_or(0),
                        created: parts.next()?.parse().unwrap_or(0),
                    })
                })
                .collect();
            Ok(Some(sessions))
        }
        1 => Ok(Some(Vec::new())),
        // 255 是 ssh 自身的失败（不可达、认证失败、主机密钥问题），原样返回它的 stderr。
        255 => {
            let detail = err.trim();
            Err(anyhow!(if detail.is_empty() {
                "ssh 连接失败（exit 255）".to_string()
            } else {
                format!("ssh 连接失败：{detail}")
            }))
        }
        code => {
            let detail = err.trim();
            Err(anyhow!(if detail.is_empty() {
                format!("tmux ls 异常退出：{code}")
            } else {
                format!("tmux ls 异常退出：{code}：{detail}")
            }))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 引入 cwd 之前的终端启动脚本（含 -u 强制 UTF-8），锁定不带 cwd 时的远端命令格式。
    fn legacy_terminal_script(name: &str) -> String {
        format!(
            r#"{TMUX_PATH_PREFIX}command -v tmux >/dev/null 2>&1 && tmux -u new -A -s '{name}' || {{ printf '\033[33m[tmux-web] 远端未安装 tmux，已回退普通 shell，断开后会话不保留。\n[tmux-web] 安装 tmux：Debian/Ubuntu 执行 sudo apt install tmux，Fedora/RHEL 执行 sudo dnf install tmux，macOS 执行 brew install tmux\033[0m\n'; exec $SHELL; }}"#,
        )
    }

    #[test]
    fn terminal_script_without_cwd_is_unchanged() {
        assert_eq!(remote_terminal_script("ssh-main", None), legacy_terminal_script("ssh-main"));
        assert_eq!(remote_terminal_script("dev-1", None), legacy_terminal_script("dev-1"));
    }

    #[test]
    fn terminal_script_with_cwd_branches_on_session_presence() {
        let script = remote_terminal_script("ssh-main", Some("/srv/app"));
        assert!(script.starts_with(TMUX_PATH_PREFIX));
        // 会话不存在：新建会话并把初始目录交给 -c（带 -u 启用 UTF-8）。
        assert!(script.contains("tmux -u new -A -s 'ssh-main' -c '/srv/app'"));
        // 会话已存在：-c 对已有会话无效，改为在会话里新开一个落在该目录的 window 再 attach。
        assert!(script.contains(
            "tmux -u new-window -t 'ssh-main:' -c '/srv/app' && tmux -u attach -t 'ssh-main'"
        ));
        // 分流顺序：先探 tmux，再探会话，都没有才回退 shell。
        let tmux_at = script.find("if command -v tmux").expect("缺 tmux 探测");
        let has_at = script.find("tmux -u has-session -t 'ssh-main'").expect("缺会话探测");
        let cd_at = script.find("cd '/srv/app' 2>/dev/null; exec $SHELL").expect("缺回退分支");
        assert!(tmux_at < has_at && has_at < cd_at);
        // 回退 shell 时也要落在该目录，与有 tmux 时一致。
        // 提示文本与无 cwd 版本逐字相同，且 printf 只包一层（不能再包成 `printf 'printf ...'`）。
        let notice_range = |script: &str| {
            let start = script.find("printf '").expect("缺回退提示");
            // 提示以 `\033[0m\n'` 收尾，截到这里的闭引号为止。
            let tail = "\\033[0m\\n'";
            let end = start + script[start..].find(tail).expect("缺提示收尾") + tail.len();
            start..end
        };
        assert_eq!(script.matches("printf '").count(), 1);
        assert_eq!(&script[notice_range(&script)], &legacy_terminal_script("ssh-main")[notice_range(&legacy_terminal_script("ssh-main"))]);
    }

    #[test]
    fn shell_quote_escapes_embedded_single_quotes() {
        assert_eq!(shell_quote("/plain/path"), "'/plain/path'");
        assert_eq!(shell_quote("/it's"), r"'/it'\''s'");
        // 空格与非 ASCII 原样保留：它们在单引号里是字面量。
        assert_eq!(shell_quote("/data/我的 目录"), "'/data/我的 目录'");
    }

    #[test]
    fn valid_cwd_accepts_device_absolute_paths() {
        assert!(valid_cwd("/"));
        assert!(valid_cwd("/srv"));
        assert!(valid_cwd("/data/我的 目录/x$(y)\"z"));
        assert!(valid_cwd(&format!("/{}", "a".repeat(MAX_CWD_BYTES - 1))));
    }

    #[test]
    fn valid_cwd_rejects_injection_surface() {
        assert!(!valid_cwd(""), "空串不是路径");
        assert!(!valid_cwd("srv"), "相对路径");
        assert!(!valid_cwd("~/srv"), "本服务不展开 ~");
        assert!(!valid_cwd("ssh://nm105/srv"), "位置 URI 不是设备内路径");
        assert!(!valid_cwd("/it's"), "单引号");
        assert!(!valid_cwd("/a\\b"), "反斜杠");
        assert!(!valid_cwd("/a\nb"), "换行");
        assert!(!valid_cwd("/a\0b"), "NUL");
        assert!(!valid_cwd(&format!("/{}", "a".repeat(MAX_CWD_BYTES))), "超长");
    }

    /// 校验通过的 cwd 一定能在 sh 里安全地拼成单引号字面量：
    /// 用 dash 风格的转义规则模拟一次往返，确认还原出的就是原字符串。
    #[test]
    fn valid_cwd_round_trips_through_shell_quote() {
        for cwd in ["/", "/srv", "/data/我的 目录/x$(y)\"z", "/a;b|c&d"] {
            assert!(valid_cwd(cwd), "{cwd:?} 应合法");
            let quoted = shell_quote(cwd);
            // 单引号字面量：去掉首尾引号即原值（校验已排除单引号，不会出现 '\'' 序列）。
            assert!(!quoted.contains("'\\''"), "{cwd:?} 不应含转义序列");
            assert_eq!(&quoted[1..quoted.len() - 1], cwd);
        }
    }

    #[test]
    fn parse_tmux_windows_extracts_pane_current_path_and_pi_sessions() {
        let out = "\
0|zsh|1|2|/srv/my app|%3
1|vim|0|1||%4
2|old|0|1
__pi_meta__2000
__pi_pids__
  101
  102
  103
__pi_pids_end__
__pi_beat__
{\"sessionId\":\"sub-1\",\"parentSessionFile\":\"/p.jsonl\",\"tmuxPane\":\"%3\",\"status\":\"running\",\"pid\":102,\"updatedAt\":1999000}
__pi_beat_end__
__pi_beat__
{\"sessionId\":\"root-1\",\"sessionFile\":\"/root.jsonl\",\"parentSessionFile\":null,\"tmuxPane\":\"%3\",\"status\":\"idle\",\"model\":\"openai/gpt-5\",\"name\":\"work\",\"pid\":101,\"updatedAt\":1990000}
__pi_beat_end__
__pi_beat__
{\"sessionId\":\"dead-1\",\"tmuxPane\":\"%4\",\"status\":\"running\",\"pid\":999,\"updatedAt\":1999000}
__pi_beat_end__
__pi_beat__
{\"sessionId\":\"stale-1\",\"tmuxPane\":\"%4\",\"status\":\"running\",\"pid\":103,\"updatedAt\":1000000}
__pi_beat_end__
";
        let windows = parse_tmux_windows(out);
        assert_eq!(windows.len(), 3);
        assert_eq!(windows[0].index, 0);
        assert_eq!(windows[0].name, "zsh");
        assert!(windows[0].active);
        assert_eq!(windows[0].panes, 2);
        assert_eq!(windows[0].cwd.as_deref(), Some("/srv/my app"));
        assert_eq!(windows[0].pane_id.as_deref(), Some("%3"));
        let pi = windows[0].pi_session.as_ref().expect("应匹配到主 Pi 会话");
        assert_eq!(pi.session_id, "root-1");
        assert_eq!(pi.session_file.as_deref(), Some("/root.jsonl"));
        assert_eq!(pi.status.as_deref(), Some("idle"));
        assert_eq!(pi.model.as_deref(), Some("openai/gpt-5"));
        assert_eq!(pi.name.as_deref(), Some("work"));
        assert_eq!(pi.subagents, 1);

        assert_eq!(windows[1].cwd, None);
        assert_eq!(windows[1].pane_id.as_deref(), Some("%4"));
        assert_eq!(windows[1].pi_session, None);
        assert_eq!(windows[2].cwd, None);
        assert_eq!(windows[2].pane_id, None);
    }

    #[test]
    fn pty_env_overrides_falls_back_to_utf8_when_locale_missing_or_non_utf8() {
        assert_eq!(
            pty_env_overrides(None, None, None),
            vec![
                ("TERM", "xterm-256color"),
                ("COLORTERM", "truecolor"),
                ("LANG", "en_US.UTF-8"),
                ("LC_CTYPE", "en_US.UTF-8"),
            ]
        );
        assert_eq!(
            pty_env_overrides(None, None, Some("C")),
            vec![
                ("TERM", "xterm-256color"),
                ("COLORTERM", "truecolor"),
                ("LANG", "en_US.UTF-8"),
                ("LC_CTYPE", "en_US.UTF-8"),
            ]
        );
        assert_eq!(
            pty_env_overrides(None, None, Some("zh_CN.UTF-8")),
            vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor")]
        );
        assert_eq!(
            pty_env_overrides(Some("en_US.utf8"), None, Some("C")),
            vec![("TERM", "xterm-256color"), ("COLORTERM", "truecolor")]
        );
    }
}
