use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use serde::{Deserialize, Serialize};

use crate::error::{ResourceError, Result};
use crate::types::{
    AgentHandshake, BrowseOutput, DownloadOutput, EntryDto, ExecOutput, GitBranchesDto, GitDiffDto,
    GitStatusDto, PresenceLockEntry, ReadOutput, SqlValue, SqliteQueryOutput, WriteOptions,
    WriteOutput,
};

pub const PROTOCOL_VERSION: u32 = 1;
/// Max single frame size: 32 MiB (covers 5 MiB write payload + headroom).
pub const MAX_FRAME_BYTES: usize = 32 * 1024 * 1024;
const HEADER_LEN: usize = 10;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum FrameKind {
    Hello = 1,
    HelloAck = 2,
    Request = 3,
    ResponseOk = 4,
    ResponseErr = 5,
    Cancel = 6,
    Ping = 7,
    Pong = 8,
    StreamEvent = 9,
    StreamInput = 10,
}

impl FrameKind {
    pub fn from_byte(b: u8) -> std::io::Result<Self> {
        match b {
            1 => Ok(Self::Hello),
            2 => Ok(Self::HelloAck),
            3 => Ok(Self::Request),
            4 => Ok(Self::ResponseOk),
            5 => Ok(Self::ResponseErr),
            6 => Ok(Self::Cancel),
            7 => Ok(Self::Ping),
            8 => Ok(Self::Pong),
            9 => Ok(Self::StreamEvent),
            10 => Ok(Self::StreamInput),
            other => Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("unknown frame kind: {other}"),
            )),
        }
    }
}

#[derive(Debug, Clone)]
pub struct Frame {
    pub stream_id: u32,
    pub kind: FrameKind,
    pub flags: u8,
    pub payload: Vec<u8>,
}

pub async fn write_frame<W: AsyncWrite + Unpin>(writer: &mut W, frame: &Frame) -> std::io::Result<()> {
    if frame.payload.len() > MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "frame exceeds MAX_FRAME_BYTES",
        ));
    }
    let mut header = [0u8; HEADER_LEN];
    header[0..4].copy_from_slice(&frame.stream_id.to_be_bytes());
    header[4] = frame.kind as u8;
    header[5] = frame.flags;
    header[6..10].copy_from_slice(&(frame.payload.len() as u32).to_be_bytes());
    writer.write_all(&header).await?;
    if !frame.payload.is_empty() {
        writer.write_all(&frame.payload).await?;
    }
    writer.flush().await
}

pub async fn read_frame<R: AsyncRead + Unpin>(reader: &mut R) -> std::io::Result<Option<Frame>> {
    let mut header = [0u8; HEADER_LEN];
    match reader.read_exact(&mut header).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let stream_id = u32::from_be_bytes([header[0], header[1], header[2], header[3]]);
    let kind = FrameKind::from_byte(header[4])?;
    let flags = header[5];
    let len = u32::from_be_bytes([header[6], header[7], header[8], header[9]]) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("frame payload too large: {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    if len > 0 {
        reader.read_exact(&mut payload).await?;
    }
    Ok(Some(Frame {
        stream_id,
        kind,
        flags,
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
        root: String,
        segments: Vec<String>,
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
    ScanPresenceLocks {
        root: String,
        segments: Vec<String>,
    },
    WatchOpen {
        root: String,
        segments: Vec<String>,
        recursive: bool,
    },
    WatchAgySessions {
        root: String,
    },
    PtyOpen {
        root: String,
        segments: Vec<String>,
        command: String,
        args: Vec<String>,
        cols: u16,
        rows: u16,
        env: Vec<(String, String)>,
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
    PresenceLocks(Vec<PresenceLockEntry>),
    StreamOpened,
    Handshake(AgentHandshake),
}

pub fn encode<T: Serialize>(value: &T) -> Result<Vec<u8>> {
    bincode::serialize(value).map_err(|e| ResourceError::io(500, format!("encode error: {e}")))
}

pub fn decode<'a, T: Deserialize<'a>>(bytes: &'a [u8]) -> Result<T> {
    bincode::deserialize(bytes).map_err(|e| ResourceError::io(500, format!("decode error: {e}")))
}
