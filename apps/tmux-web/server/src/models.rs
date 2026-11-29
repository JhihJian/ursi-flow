use serde::{Deserialize, Serialize};

/// fs-web 设备清单里的一台设备：名称 + 一条 ssh 命令。
/// 本服务不持有设备数据，只转发与消费。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Device {
    pub name: String,
    pub command: String,
}

/// `GET /api/devices` 的响应，与 fs-web 的设备清单同形。
#[derive(Debug, Serialize)]
pub struct DevicesResponse {
    pub devices: Vec<Device>,
}

#[derive(Debug, Serialize)]
pub struct SuccessResponse {
    pub success: bool,
}

/// 远端一条 tmux 会话：名称、attach 的客户端数、创建时间（unix 秒）。
#[derive(Debug, Clone, Serialize)]
pub struct TmuxSession {
    pub name: String,
    pub attached: u64,
    pub created: u64,
}

#[derive(Debug, Serialize)]
pub struct TmuxSessionsResponse {
    /// None 表示远端没有 tmux（已回退普通 shell）。
    pub sessions: Option<Vec<TmuxSession>>,
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

/// 远端某个 tmux window 活动窗格中正在运行的 Pi 会话（经心跳文件反查）。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct TmuxPiSession {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// 同一窗格内关联运行中的 subagent 数量。
    #[serde(default, skip_serializing_if = "is_zero")]
    pub subagents: u32,
}

/// 远端 tmux 会话里的一个 window（终端内 tmux 状态栏里的「标签」）。
#[derive(Debug, Clone, Serialize)]
pub struct TmuxWindow {
    /// window 序号，tmux 的切换/关闭都以序号为准。
    pub index: u32,
    pub name: String,
    /// 是否为该会话的当前 window。
    pub active: bool,
    /// 该 window 的窗格数（tmux 可再分屏）。
    pub panes: u32,
    /// 该 window 当前活动窗格的工作目录（`#{pane_current_path}`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// 该 window 当前活动窗格的 tmux pane id（`#{pane_id}`，如 `%3`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pane_id: Option<String>,
    /// 当前窗格中运行的 Pi 会话（需远端安装 pi-session-heartbeat 扩展）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pi_session: Option<TmuxPiSession>,
}

#[derive(Debug, Serialize)]
pub struct TmuxWindowsResponse {
    /// None 表示远端没有 tmux（已回退普通 shell）。
    pub windows: Option<Vec<TmuxWindow>>,
}

/// 新建 window 的请求体：名称可空（tmux 默认以当前程序命名）。
#[derive(Debug, Deserialize)]
pub struct CreateTmuxWindowRequest {
    #[serde(default)]
    pub name: String,
}

