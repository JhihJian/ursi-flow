use std::sync::OnceLock;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::Deserialize;
use tokio::sync::mpsc;

use crate::devices::is_valid_device;
use crate::fs_client::{FsClient, FsError};
use crate::metrics::HostMetrics;
use crate::models::{DevicesResponse, SuccessResponse};
use crate::session::{
    valid_cwd, valid_tmux_session, ControlMessage, WsEvent, EVENT_CAPACITY, INPUT_CAPACITY,
    MAX_CWD_BYTES, WS_TEXT_LIMIT_BYTES,
};

/// 全局共享状态：只有 fs-web 客户端。会话状态完全由远端 tmux 承担，设备数据由 fs-web 持有，
/// 本服务没有自己的存储。
pub struct AppState {
    pub fs: FsClient,
}

static APP: OnceLock<AppState> = OnceLock::new();

/// 初始化全局状态，重复初始化视为程序错误。
pub fn init_app(fs: FsClient) {
    if APP.set(AppState { fs }).is_err() {
        panic!("app state 重复初始化");
    }
}

/// 处理器里直接取全局状态；未初始化时 panic 属于程序缺陷。
pub fn app_state() -> &'static AppState {
    APP.get().expect("app state 未初始化")
}

pub type AppResult<T> = Result<T, AppError>;

/// API 错误：统一转 JSON `{error, code}`。
#[derive(Debug)]
pub enum AppError {
    BadRequest(String),
    /// 设备名合法，但 fs-web 的连接表里没有这台设备。
    DeviceNotFound(String),
    /// fs-web 未配置或不可达，设备相关操作暂时做不了。
    FsUnavailable(String),
    /// 上游 SSH 失败（连接不上、认证失败等），消息直接面向用户。
    Ssh(String),
    /// 远端不是 Linux：只是没有 `/proc` 可采样，不是故障，前端当「不支持」展示。
    MetricsUnsupported(String),
    Internal(anyhow::Error),
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let (status, code, error) = match self {
            AppError::BadRequest(message) => (StatusCode::BAD_REQUEST, "bad_request", message),
            AppError::DeviceNotFound(message) => {
                (StatusCode::NOT_FOUND, "device_not_found", message)
            }
            AppError::FsUnavailable(message) => {
                (StatusCode::SERVICE_UNAVAILABLE, "fs_unavailable", message)
            }
            AppError::Ssh(message) => (StatusCode::BAD_GATEWAY, "ssh_error", message),
            // 422 而不是 5xx：请求本身没问题，是这台设备不提供这项采样。
            AppError::MetricsUnsupported(message) => {
                (StatusCode::UNPROCESSABLE_ENTITY, "metrics_unsupported", message)
            }
            AppError::Internal(error) => {
                println!("内部错误：{error:#}");
                (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "internal",
                    "内部错误".to_string(),
                )
            }
        };
        let body = serde_json::json!({ "error": error, "code": code });
        (status, Json(body)).into_response()
    }
}

impl<E: Into<anyhow::Error>> From<E> for AppError {
    fn from(error: E) -> Self {
        AppError::Internal(error.into())
    }
}

pub fn bad_request(message: impl Into<String>) -> AppError {
    AppError::BadRequest(message.into())
}

/// fs-web 的失败映射成 API 错误：未配置/不可达 503 `fs_unavailable`，设备不存在 404 `device_not_found`。
fn fs_error(error: FsError) -> AppError {
    match error {
        FsError::Unavailable(message) => AppError::FsUnavailable(message),
        FsError::DeviceNotFound(message) => AppError::DeviceNotFound(message),
    }
}

/// 按设备名取 ssh 参数：先校验设备名，不合法直接 400 且不问 fs-web；再问 fs-web。
/// 所有按设备名寻址的处理器都从这里进。
async fn device_ssh_args(device: &str) -> AppResult<Vec<String>> {
    if !is_valid_device(device) {
        return Err(bad_request(format!("非法设备名：{device}")));
    }
    app_state().fs.ssh_args(device).await.map_err(fs_error)
}

/// `GET /api/devices`：转发 fs-web 的设备清单，供前端刷新用（前端不直接打 fs-web）。
pub async fn get_devices() -> AppResult<Json<DevicesResponse>> {
    let devices = app_state().fs.list_devices().await.map_err(fs_error)?;
    Ok(Json(DevicesResponse { devices }))
}

/// `GET /api/devices/{device}/tmux-sessions`：列出远端 tmux 会话。
pub async fn get_tmux_sessions(
    Path(device): Path<String>,
) -> AppResult<Json<crate::models::TmuxSessionsResponse>> {
    let base = device_ssh_args(&device).await?;
    let sessions = crate::session::list_tmux_sessions(&base)
        .await
        .map_err(|error| AppError::Ssh(format!("{error:#}")))?;
    Ok(Json(crate::models::TmuxSessionsResponse { sessions }))
}

/// window 序号路径参数校验。
fn window_index(index: u32) -> AppResult<u32> {
    // tmux 默认 base-index 0，上限 999 足够；避免把任意数字拼进目标串。
    if index <= 999 {
        Ok(index)
    } else {
        Err(bad_request(format!("非法 window 序号：{index}")))
    }
}

/// `GET /api/devices/{device}/tmux-sessions/{name}/windows`：列出会话内的 window。
pub async fn get_tmux_windows(
    Path((device, name)): Path<(String, String)>,
) -> AppResult<Json<crate::models::TmuxWindowsResponse>> {
    if !valid_tmux_session(&name) {
        return Err(bad_request(format!("非法 tmux 会话名：{name}")));
    }
    let base = device_ssh_args(&device).await?;
    let windows = crate::session::list_tmux_windows(&base, &name)
        .await
        .map_err(|error| AppError::Ssh(format!("{error:#}")))?;
    Ok(Json(crate::models::TmuxWindowsResponse { windows }))
}

/// `POST /api/devices/{device}/tmux-sessions/{name}/windows`：新建 window。
pub async fn post_tmux_window(
    Path((device, name)): Path<(String, String)>,
    request: Option<Json<crate::models::CreateTmuxWindowRequest>>,
) -> AppResult<Json<SuccessResponse>> {
    if !valid_tmux_session(&name) {
        return Err(bad_request(format!("非法 tmux 会话名：{name}")));
    }
    // 请求体可省略或名称为空：tmux 默认以当前程序命名。
    let window_name = request
        .map(|Json(body)| body.name.trim().to_string())
        .unwrap_or_default();
    if window_name.len() > 64
        || !window_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(bad_request(format!("非法 window 名：{window_name}")));
    }
    let base = device_ssh_args(&device).await?;
    crate::session::new_tmux_window(&base, &name, &window_name)
        .await
        .map_err(|error| AppError::Ssh(format!("{error:#}")))?;
    Ok(Json(SuccessResponse { success: true }))
}

/// `POST /api/devices/{device}/tmux-sessions/{name}/windows/{index}/select`：切换当前 window。
pub async fn select_tmux_window(
    Path((device, name, index)): Path<(String, String, u32)>,
) -> AppResult<Json<SuccessResponse>> {
    if !valid_tmux_session(&name) {
        return Err(bad_request(format!("非法 tmux 会话名：{name}")));
    }
    window_index(index)?;
    let base = device_ssh_args(&device).await?;
    crate::session::select_tmux_window(&base, &name, index)
        .await
        .map_err(|error| AppError::Ssh(format!("{error:#}")))?;
    Ok(Json(SuccessResponse { success: true }))
}

/// `DELETE /api/devices/{device}/tmux-sessions/{name}/windows/{index}`：关闭 window。
pub async fn delete_tmux_window(
    Path((device, name, index)): Path<(String, String, u32)>,
) -> AppResult<Json<SuccessResponse>> {
    if !valid_tmux_session(&name) {
        return Err(bad_request(format!("非法 tmux 会话名：{name}")));
    }
    window_index(index)?;
    let base = device_ssh_args(&device).await?;
    crate::session::kill_tmux_window(&base, &name, index)
        .await
        .map_err(|error| AppError::Ssh(format!("{error:#}")))?;
    Ok(Json(SuccessResponse { success: true }))
}

/// `DELETE /api/devices/{device}/tmux-sessions/{name}`：移除远端 tmux 会话。
/// 服务端不维护会话，会话存活状态以远端 tmux 为准。
pub async fn delete_tmux_session(
    Path((device, name)): Path<(String, String)>,
) -> AppResult<Json<SuccessResponse>> {
    if !valid_tmux_session(&name) {
        return Err(bad_request(format!("非法 tmux 会话名：{name}")));
    }
    let base = device_ssh_args(&device).await?;
    crate::session::kill_tmux_session(&base, &name)
        .await
        .map_err(|error| AppError::Ssh(format!("{error:#}")))?;
    Ok(Json(SuccessResponse { success: true }))
}

/// `GET /api/devices/{device}/metrics`：采样远端设备资源。
/// 每次请求执行一轮独立的批量 ssh，服务端不保存任何采样状态。
pub async fn get_metrics(Path(device): Path<String>) -> AppResult<Json<HostMetrics>> {
    let base = device_ssh_args(&device).await?;
    let metrics = crate::metrics::sample(&base).await.map_err(|error| {
        let text = format!("{error:#}");
        if text.contains("不是 Linux") {
            AppError::MetricsUnsupported(text)
        } else {
            AppError::Ssh(text)
        }
    })?;
    Ok(Json(metrics))
}

#[derive(Debug, Deserialize)]
pub struct TerminalQuery {
    tmux_session: Option<String>,
    /// 初始 PTY 尺寸，取自前端终端面板实际大小，避免 80×24 闪排。
    cols: Option<u32>,
    rows: Option<u32>,
    /// 远端初始目录（设备内绝对路径）。缺省时由远端 tmux 自行决定 cwd。
    cwd: Option<String>,
}

/// 校验初始尺寸，缺省或非法时回退 80×24。
fn initial_size(query: &TerminalQuery) -> (u32, u32) {
    const MAX: u32 = 500;
    match (query.cols, query.rows) {
        (Some(cols), Some(rows)) if (2..=MAX).contains(&cols) && (2..=MAX).contains(&rows) => {
            (cols, rows)
        }
        _ => (80, 24),
    }
}

/// `GET /api/devices/{device}/terminal`：终端 WebSocket。
///
/// 升级即启动 ssh 子进程（本地 PTY），执行 tmux 启动命令（无 tmux 回退普通 shell）。
/// 认证失败、主机不可达等错误由 OpenSSH 原样输出到终端，并以 `{"type":"closed"}`
/// 文本帧收尾。WS 关闭即终止子进程；远端 tmux 会话不受影响。
pub async fn get_terminal_ws(
    Path(device): Path<String>,
    Query(query): Query<TerminalQuery>,
    ws: WebSocketUpgrade,
) -> AppResult<Response> {
    let base = device_ssh_args(&device).await?;
    let tmux_session = match &query.tmux_session {
        Some(name) => {
            if !valid_tmux_session(name) {
                return Err(bad_request(format!("非法 tmux 会话名：{name}")));
            }
            name.clone()
        }
        None => crate::session::DEFAULT_TMUX_SESSION.to_string(),
    };
    let (cols, rows) = initial_size(&query);
    // `?cwd=`（空串）按未提供处理；其余原样校验，不 trim：空格在文件名里是合法字符。
    let cwd = match query.cwd.as_deref().filter(|cwd| !cwd.is_empty()) {
        None => None,
        Some(cwd) if valid_cwd(cwd) => Some(cwd.to_string()),
        Some(cwd) => {
            return Err(bad_request(format!("非法 cwd：必须是设备内绝对路径，不含单引号、反斜杠、NUL 与换行，最长 {MAX_CWD_BYTES} 字节，收到：{cwd:?}")));
        }
    };

    let (event_tx, event_rx) = mpsc::channel::<WsEvent>(EVENT_CAPACITY);
    let (input_tx, input_rx) = mpsc::channel::<ControlMessage>(INPUT_CAPACITY);
    tokio::spawn(crate::session::run_terminal(
        base,
        Some(tmux_session),
        cwd,
        cols,
        rows,
        input_rx,
        event_tx,
    ));

    Ok(ws.on_upgrade(move |socket| run_ws_socket(socket, event_rx, input_tx)))
}

async fn run_ws_socket(
    mut socket: WebSocket,
    mut event_rx: mpsc::Receiver<WsEvent>,
    input_tx: mpsc::Sender<ControlMessage>,
) {
    loop {
        tokio::select! {
            event = event_rx.recv() => {
                match event {
                    Some(WsEvent::Data(bytes)) => {
                        if socket.send(Message::Binary(bytes)).await.is_err() {
                            break;
                        }
                    }
                    Some(WsEvent::Error { message }) => {
                        let text = serde_json::to_string(&serde_json::json!({
                            "type": "error",
                            "message": message,
                        }))
                        .unwrap_or_default();
                        let _ = socket.send(Message::Text(text.into())).await;
                        break;
                    }
                    Some(WsEvent::Closed { message }) => {
                        let text = serde_json::to_string(&serde_json::json!({
                            "type": "closed",
                            "message": message,
                        }))
                        .unwrap_or_default();
                        let _ = socket.send(Message::Text(text.into())).await;
                        break;
                    }
                    None => break,
                }
            }
            message = socket.recv() => {
                match message {
                    Some(Ok(Message::Text(text))) => {
                        if let Some(control) = parse_control(&text) {
                            if input_tx.send(control).await.is_err() {
                                break;
                            }
                        }
                    }
                    // 二进制帧与非法帧都直接断开：协议只允许 JSON 文本。
                    Some(Ok(Message::Binary(_))) | Some(Ok(Message::Ping(_))) | Some(Ok(Message::Pong(_))) => {}
                    Some(Err(_)) | None => break,
                    Some(Ok(_)) => {}
                }
            }
        }
    }
    // socket 被 drop 时自动发送 close 帧。
}

/// 解析 WS 文本帧为控制消息。超限或格式非法的帧直接丢弃。
fn parse_control(text: &str) -> Option<ControlMessage> {
    if text.len() > WS_TEXT_LIMIT_BYTES {
        return None;
    }
    let value: serde_json::Value = serde_json::from_str(text).ok()?;
    match value.get("type")?.as_str()? {
        "input" => {
            let data = value.get("data")?.as_str()?;
            Some(ControlMessage::Input(data.to_string()))
        }
        "resize" => {
            let cols = value.get("cols")?.as_u64()?;
            let rows = value.get("rows")?.as_u64()?;
            if cols == 0 || rows == 0 || cols > 500 || rows > 500 {
                return None;
            }
            Some(ControlMessage::Resize {
                cols: cols as u32,
                rows: rows as u32,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::to_bytes;

    async fn error_body(error: AppError) -> (StatusCode, serde_json::Value) {
        let response = error.into_response();
        let status = response.status();
        let bytes = to_bytes(response.into_body(), 4096).await.expect("读响应体失败");
        (status, serde_json::from_slice(&bytes).expect("响应体不是 JSON"))
    }

    /// fs-web 的两种失败必须落成契约里的状态码与错误码。
    #[tokio::test]
    async fn fs_errors_map_to_503_and_404() {
        let (status, body) = error_body(fs_error(FsError::Unavailable("连不上".into()))).await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(body["code"], "fs_unavailable");

        let (status, body) = error_body(fs_error(FsError::DeviceNotFound("没有 nm105".into()))).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(body["code"], "device_not_found");
    }
}
