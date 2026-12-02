use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use serde::{Deserialize, Serialize};

use crate::error::{ResourceError, Result};
use crate::types::{
    BrowseOutput, DownloadOutput, EntryDto, ExecOutput, GitBranchesDto, GitDiffDto,
    GitStatusDto, ReadOutput, SqlValue, SqliteQueryOutput, WriteOptions, WriteOutput,
};

pub const PROTOCOL_VERSION: u32 = 1;
/// Max single frame size: 32 MiB (covers 5 MiB write payload + headroom).
pub const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const HEADER_LEN: usize = 10;

macro_rules! frame_kinds {
    ($($name:ident = $v:literal),* $(,)?) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        #[repr(u8)]
        pub enum FrameKind { $($name = $v),* }
        impl FrameKind {
            fn from_byte(b: u8) -> std::io::Result<Self> {
                match b { $($v => Ok(Self::$name),)* other => Err(bad_data(format!("unknown frame kind: {other}"))) }
            }
        }
    };
}

frame_kinds! {
    Hello = 1, HelloAck = 2, Request = 3, ResponseOk = 4, ResponseErr = 5,
    Cancel = 6, Ping = 7, Pong = 8, StreamEvent = 9, StreamInput = 10,
}

fn bad_data(msg: impl Into<String>) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::InvalidData, msg.into())
}

#[derive(Debug, Clone)]
pub struct Frame {
    pub stream_id: u32,
    pub kind: FrameKind,
    pub flags: u8,
    pub payload: Vec<u8>,
}

impl Frame {
    pub fn new(stream_id: u32, kind: FrameKind, payload: Vec<u8>) -> Self {
        Self { stream_id, kind, flags: 0, payload }
    }

    /// 错误响应帧。
    pub fn error(stream_id: u32, err: &ResourceError) -> Self {
        Self::new(stream_id, FrameKind::ResponseErr, encode(err).unwrap_or_default())
    }
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, frame: &Frame) -> std::io::Result<()> {
    let mut header = [0u8; HEADER_LEN];
    header[0..4].copy_from_slice(&frame.stream_id.to_be_bytes());
    header[4] = frame.kind as u8;
    header[5] = frame.flags;
    let len: u32 = frame
        .payload
        .len()
        .try_into()
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidInput, "frame exceeds MAX_FRAME_BYTES"))?;
    header[6..10].copy_from_slice(&len.to_be_bytes());
    writer.write_all(&header).await?;
    writer.write_all(&frame.payload).await?;
    writer.flush().await
}

/// 读一帧。对端干净关闭时返回 `None`，帧头超限视为协议错误。
pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER_LEN];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let stream_id = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let kind = FrameKind::from_byte(header[4])?;
    let len = u32::from_be_bytes([header[6], header[7], header[8], header[9]]) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(bad_data(format!("frame payload too large: {len}")));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload).await?;
    Ok(Some(Frame {
        stream_id,
        kind,
        flags: header[5],
        payload,
    }))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Request {
    Realize {
        root: String,
    },
    Browse {
        root: String,
    },
    CreateDir {
        root: String,
        name: String,
    },
    List {
        root: String,
        segments: Vec<String>,
    },
    Read {
        root: String,
        segments: Vec<String>,
    },
    Download {
        root: String,
        segments: Vec<String>,
    },
    Write {
        root: String,
        segments: Vec<String>,
        content: Vec<u8>,
        options: WriteOptions,
    },
    Stat {
        root: String,
        segments: Vec<String>,
    },
    Mkdir {
        root: String,
        segments: Vec<String>,
    },
    Rename {
        root: String,
        segments: Vec<String>,
        new_name: String,
    },
    Delete {
        root: String,
        segments: Vec<String>,
    },
    GitStatus {
        root: String,
    },
    GitBranches {
        root: String,
    },
    GitPush {
        root: String,
    },
    GitPull {
        root: String,
    },
    GitDiff {
        root: String,
        segments: Vec<String>,
        staged: bool,
    },
    GitStage {
        root: String,
        segments: Vec<String>,
    },
    GitUnstage {
        root: String,
        segments: Vec<String>,
    },
    GitCommit {
        root: String,
        message: String,
    },
    Exec {
        cwd: String,
        command: String,
        args: Vec<String>,
        timeout_ms: Option<u64>,
    },
    SqliteQuery {
        root: String,
        segments: Vec<String>,
        sql: String,
        params: Vec<SqlValue>,
    },
    WatchOpen {
        root: String,
        segments: Vec<String>,
        recursive: bool,
    },
    WatchDirFiles {
        root: String,
        segments: Vec<String>,
        suffix: String,
    },
    PtyOpen {
        cwd: String,
        command: String,
        args: Vec<String>,
        cols: u16,
        rows: u16,
        env: Vec<(String, String)>,
    },
    Spawn {
        cwd: String,
        command: String,
        args: Vec<String>,
        env: Vec<(String, String)>,
        timeout_ms: Option<u64>,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Response {
    Realize(String),
    Browse(BrowseOutput),
    CreateDir(String),
    List(Vec<EntryDto>),
    Read(ReadOutput),
    Download(DownloadOutput),
    Write(WriteOutput),
    Stat(EntryDto),
    Mkdir(EntryDto),
    Rename(EntryDto),
    Unit,
    GitStatus(GitStatusDto),
    GitBranches(GitBranchesDto),
    GitDiff(GitDiffDto),
    Exec(ExecOutput),
    SqliteQuery(SqliteQueryOutput),
    StreamOpened,
}

impl Response {
    /// 把响应解开成它载荷的 JSON，给 N-API 层直接返回。`Unit` 是 `null`。
    ///
    /// DTO 里为 `None` 的字段会被删掉而不是写成 `null`：JS 侧的形状是「字段缺席」（`undefined`），
    /// 这与原来 napi 直接构造对象时 `Option::None` 的表现一致。bincode 协议不受影响，`None` 仍带 tag。
    pub fn into_json(self) -> Result<serde_json::Value> {
        use serde_json::json;
        macro_rules! dto {
            ($($variant:ident),*) => {
                $(if let Self::$variant(v) = self { return Ok(strip_none(serde_json::to_value(v).map_err(json_err)?)); })*
            };
        }
        dto!(Browse, List, Read, Write, Stat, Mkdir, Rename, GitStatus, GitBranches, GitDiff, Exec, SqliteQuery);
        Ok(match self {
            Self::Realize(v) | Self::CreateDir(v) => json!(v),
            _ => serde_json::Value::Null,
        })
    }
}

/// 递归删掉对象里值为 `null` 的字段。
fn strip_none(v: serde_json::Value) -> serde_json::Value {
    match v {
        serde_json::Value::Object(map) => {
            serde_json::Value::Object(map.into_iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k, strip_none(v))).collect())
        }
        serde_json::Value::Array(a) => serde_json::Value::Array(a.into_iter().map(strip_none).collect()),
        other => other,
    }
}

fn json_err(e: serde_json::Error) -> ResourceError {
    ResourceError::io(500, e.to_string())
}

pub fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    bincode::serialize(value).map_err(|e| ResourceError::io(500, format!("encode error: {e}")))
}

pub fn decode<'a, T: Deserialize<'a>>(bytes: &'a [u8]) -> Result<T> {
    bincode::deserialize(bytes).map_err(|e| ResourceError::io(500, format!("decode error: {e}")))
}
