use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ResourceTarget {
    Local {
        root: String,
    },
    Ssh {
        device: String,
        ssh_args: Vec<String>,
        root: String,
    },
}

impl ResourceTarget {
    pub fn root(&self) -> &str {
        match self {
            Self::Local { root } | Self::Ssh { root, .. } => root,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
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
pub struct WriteOptions {
    pub expect_mtime: Option<f64>,
    pub overwrite: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WriteOutput {
    pub mtime: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
#[serde(rename_all = "snake_case")]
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

#[derive(Debug, Clone, Serialize, Deserialize)]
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
pub struct ExecOutput {
    pub exit_code: i32,
    pub stdout: String,
    pub stderr: String,
    pub timed_out: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PresenceLockEntry {
    pub conversation_id: String,
    pub pid: u32,
    pub tmux_pane: Option<String>,
    pub cwd: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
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
#[serde(rename_all = "snake_case")]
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
pub enum StreamEvent {
    Watch(WatchEventDto),
    AgySnapshot(String),
    PtyData(Vec<u8>),
    PtyExit(Option<i32>),
    Error(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StreamInput {
    PtyWrite(Vec<u8>),
    PtyResize { cols: u16, rows: u16 },
}
