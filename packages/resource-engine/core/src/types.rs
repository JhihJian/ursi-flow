//! 引擎的领域模型。所有 DTO 同时是三件事：N-API 返回给 JS 的形状（`camelCase`）、
//! SSH 帧里 bincode 的编码形状、Rust 侧的类型。三者共用一个定义，不再逐层转换。

use serde::{Deserialize, Serialize};
use std::sync::Arc;

/// 一次操作的目标。本机只有 root，远程多一个设备名与它的 ssh 参数。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResourceTarget {
    pub root: String,
    pub device: Option<String>,
    #[serde(default)]
    pub ssh_args: Vec<String>,
}

impl ResourceTarget {
    pub fn is_ssh(&self) -> bool {
        self.device.is_some()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryType {
    Dir,
    File,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EntryDto {
    pub name: String,
    #[serde(rename = "type")]
    pub entry_type: EntryType,
    pub size: u64,
    pub mtime: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowseOutput {
    pub real_path: String,
    pub parent_path: Option<String>,
    pub entries: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadOutput {
    pub content: String,
    pub mtime: f64,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DownloadOutput {
    pub filename: String,
    pub mime: String,
    pub data: Vec<u8>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteOptions {
    pub expect_mtime: Option<f64>,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteOutput {
    pub mtime: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitChangeKind {
    Dir,
    File,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitChangeDto {
    pub path: Vec<String>,
    pub index: String,
    pub worktree: String,
    pub kind: GitChangeKind,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitStatusDto {
    pub is_repo: bool,
    pub root: Option<String>,
    pub branch: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub latest_commit_title: Option<String>,
    pub changes: Vec<GitChangeDto>,
    pub additions: u32,
    pub deletions: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GitBranchNodeKind {
    Dir,
    Branch,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitBranchNodeDto {
    pub name: String,
    pub kind: GitBranchNodeKind,
    pub hash: Option<String>,
    pub current: Option<bool>,
    pub upstream: Option<String>,
    pub children: Option<Vec<GitBranchNodeDto>>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitBranchesDto {
    pub is_repo: bool,
    pub branch: Option<String>,
    pub locals: Vec<GitBranchNodeDto>,
    pub remotes: Vec<GitBranchNodeDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitDiffDto {
    pub supported: bool,
    pub status: String,
    pub patch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentHandshake {
    pub version: String,
    pub os: String,
    pub arch: String,
    pub git: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub enum SqlValue {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
    Blob(Vec<u8>),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SqliteQueryOutput {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<SqlValue>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WatchEventKind {
    Create,
    Modify,
    Remove,
    Other,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchEventDto {
    pub kind: WatchEventKind,
    pub paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileContentDelta {
    pub upserts: Vec<(String, String)>,
    pub removes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StreamEvent {
    Watch(WatchEventDto),
    FileChange(FileContentDelta),
    PtyData(Vec<u8>),
    PtyExit(Option<i32>),
    SpawnStdout(Vec<u8>),
    SpawnStderr(Vec<u8>),
    SpawnExit { exit_code: Option<i32>, timed_out: bool },
    Error(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum SpawnSignal {
    Term,
    Kill,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StreamInput {
    PtyWrite(Vec<u8>),
    PtyResize { cols: u16, rows: u16 },
    SpawnStdin(Vec<u8>),
    SpawnCloseStdin,
    SpawnKill(SpawnSignal),
}

/// 一条流的生命周期句柄：事件接收端、写回端与取消动作。
pub struct StreamHandle {
    pub events: tokio::sync::mpsc::UnboundedReceiver<StreamEvent>,
    pub input: Option<StreamInputSender>,
    cancel: Option<Box<dyn FnOnce() + Send>>,
}

/// 往流里写输入。本机是通道发送端，远程是 mux 帧发送，统一成一个函数签名。
pub type StreamInputSender = Arc<dyn Fn(StreamInput) -> crate::error::Result<()> + Send + Sync>;

impl StreamHandle {
    pub fn new(
        events: tokio::sync::mpsc::UnboundedReceiver<StreamEvent>,
        input: Option<StreamInputSender>,
        cancel: Box<dyn FnOnce() + Send>,
    ) -> Self {
        Self {
            events,
            input,
            cancel: Some(cancel),
        }
    }

    pub fn write(&self, data: Vec<u8>) -> crate::error::Result<()> {
        self.send(StreamInput::PtyWrite(data))
    }

    pub fn resize(&self, cols: u16, rows: u16) -> crate::error::Result<()> {
        self.send(StreamInput::PtyResize { cols, rows })
    }

    fn send(&self, input: StreamInput) -> crate::error::Result<()> {
        let tx = self
            .input
            .as_ref()
            .ok_or_else(|| crate::error::ResourceError::io(500, "PTY 已关闭"))?;
        tx(input)
    }
}

impl Drop for StreamHandle {
    fn drop(&mut self) {
        if let Some(f) = self.cancel.take() {
            f();
        }
    }
}
