//! N-API 绑定。每个方法只做三件事：把 JS 对象转成 `ResourceTarget`、构造 `Request`、
//! 把 `Response` 变成 JSON 字符串交回 JS。DTO 的形状由 `core::types` 一处定义。

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ErrorStrategy, ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use ursi_resource_core::error::ResourceError;
use ursi_resource_core::protocol::Request;
use ursi_resource_core::types::{ResourceTarget, SqlValue, StreamEvent};
use ursi_resource_core::ResourceEngine;

fn to_napi_err(err: ResourceError) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("URSI_RES_ERR:{}:{}:{}", err.code.as_str(), err.status, err.message),
    )
}

fn js_err(e: impl std::fmt::Display) -> Error {
    Error::new(Status::InvalidArg, e.to_string())
}

/// JS 传来的目标：`{ kind: "local" | "ssh", root, device?, sshArgs? }`。
#[napi(object)]
pub struct JsTarget {
    pub kind: String,
    pub root: String,
    pub device: Option<String>,
    pub ssh_args: Option<Vec<String>>,
}

impl TryFrom<JsTarget> for ResourceTarget {
    type Error = Error;
    fn try_from(v: JsTarget) -> Result<Self> {
        match v.kind.as_str() {
            "local" => Ok(ResourceTarget {
                root: v.root,
                device: None,
                ssh_args: Vec::new(),
            }),
            "ssh" => Ok(ResourceTarget {
                root: v.root,
                device: Some(v.device.filter(|d| !d.is_empty()).ok_or_else(|| js_err("ssh target requires device"))?),
                ssh_args: v.ssh_args.unwrap_or_default(),
            }),
            other => Err(js_err(format!("unknown target kind: {other}"))),
        }
    }
}

#[napi(object)]
pub struct JsWriteOptions {
    pub expect_mtime: Option<f64>,
    pub overwrite: Option<bool>,
}

#[napi(object)]
pub struct JsPtyOptions {
    pub command: String,
    pub args: Option<Vec<String>>,
    pub cols: u32,
    pub rows: u32,
    pub env: Option<Vec<JsPtyEnvVar>>,
}

#[napi(object)]
pub struct JsPtyEnvVar {
    pub key: String,
    pub value: String,
}

#[napi(object)]
pub struct JsSpawnOptions {
    pub command: String,
    pub args: Option<Vec<String>>,
    pub env: Option<Vec<JsPtyEnvVar>>,
    pub timeout_ms: Option<f64>,
}

/// 流事件的统一 JS 形状。流式能力共用一个结构，TS 层按 `kind` 还原成各自原来的形状。
#[napi(object)]
pub struct JsStreamEvent {
    /// watch: create | modify | remove | other | error
    /// watchDirFiles: fileChange
    /// openPty: data | exit | error
    /// spawn: stdout | stderr | exit | error
    pub kind: String,
    pub paths: Vec<String>,
    pub error: Option<String>,
    pub upserts: Vec<JsFileContent>,
    pub removes: Vec<String>,
    pub data: Option<Buffer>,
    pub exit_code: Option<i32>,
    pub timed_out: Option<bool>,
}

#[napi(object)]
pub struct JsFileContent {
    pub name: String,
    pub content: String,
}

fn to_js_event(ev: StreamEvent) -> JsStreamEvent {
    let mut e = JsStreamEvent {
        kind: String::new(),
        paths: Vec::new(),
        error: None,
        upserts: Vec::new(),
        removes: Vec::new(),
        data: None,
        exit_code: None,
        timed_out: None,
    };
    match ev {
        StreamEvent::Watch(w) => {
            e.kind = serde_json::to_value(w.kind).ok().and_then(|v| v.as_str().map(str::to_string)).unwrap_or_default();
            e.paths = w.paths;
        }
        StreamEvent::FileChange(d) => {
            e.kind = "fileChange".into();
            e.upserts = d.upserts.into_iter().map(|(name, content)| JsFileContent { name, content }).collect();
            e.removes = d.removes;
        }
        StreamEvent::PtyData(data) => {
            e.kind = "data".into();
            e.data = Some(Buffer::from(data));
        }
        StreamEvent::PtyExit(code) => {
            e.kind = "exit".into();
            e.exit_code = code;
        }
        StreamEvent::SpawnStdout(data) => {
            e.kind = "stdout".into();
            e.data = Some(Buffer::from(data));
        }
        StreamEvent::SpawnStderr(data) => {
            e.kind = "stderr".into();
            e.data = Some(Buffer::from(data));
        }
        StreamEvent::SpawnExit { exit_code, timed_out } => {
            e.kind = "exit".into();
            e.exit_code = exit_code;
            e.timed_out = Some(timed_out);
        }
        StreamEvent::Error(msg) => {
            e.kind = "error".into();
            e.error = Some(msg);
        }
    }
    e
}

/// 事件泵：把流的事件持续推给 JS 回调，直到流结束或 `close()`。
/// `handle` 由泵任务持有，`close()` 时 abort 泵，`handle` 随之 drop 并触发取消。
struct JsStream {
    pump: Mutex<Option<tokio::task::JoinHandle<()>>>,
}

impl JsStream {
    fn close(&self) {
        if let Some(pump) = self.pump.lock().unwrap().take() {
            pump.abort();
        }
    }
}

#[napi]
pub struct JsStreamHandle {
    inner: JsStream,
    /// PTY 流才有：往对端写输入。
    pty: Option<Arc<dyn Fn(ursi_resource_core::types::StreamInput) -> ursi_resource_core::error::Result<()> + Send + Sync>>,
}

#[napi]
impl JsStreamHandle {
    #[napi]
    pub fn close(&self) {
        self.inner.close();
    }

    #[napi]
    pub fn write(&self, data: Buffer) -> Result<()> {
        self.send_input(ursi_resource_core::types::StreamInput::PtyWrite(data.to_vec()))
    }

    #[napi]
    pub fn resize(&self, cols: u32, rows: u32) -> Result<()> {
        self.send_input(ursi_resource_core::types::StreamInput::PtyResize {
            cols: cols.clamp(2, u16::MAX as u32) as u16,
            rows: rows.clamp(2, u16::MAX as u32) as u16,
        })
    }

    #[napi]
    pub fn write_stdin(&self, data: Buffer) -> Result<()> {
        self.send_input(ursi_resource_core::types::StreamInput::SpawnStdin(data.to_vec()))
    }

    #[napi]
    pub fn close_stdin(&self) -> Result<()> {
        self.send_input(ursi_resource_core::types::StreamInput::SpawnCloseStdin)
    }

    #[napi]
    pub fn kill(&self, signal: Option<String>) -> Result<()> {
        let sig = match signal.as_deref() {
            None | Some("SIGTERM") => ursi_resource_core::types::SpawnSignal::Term,
            Some("SIGKILL") => ursi_resource_core::types::SpawnSignal::Kill,
            Some(other) => return Err(js_err(format!("unknown signal: {other}"))),
        };
        self.send_input(ursi_resource_core::types::StreamInput::SpawnKill(sig))
    }

    fn send_input(&self, input: ursi_resource_core::types::StreamInput) -> Result<()> {
        let f = self.pty.as_ref().ok_or_else(|| Error::new(Status::GenericFailure, "PTY handle closed"))?;
        f(input).map_err(to_napi_err)
    }
}

#[napi]
pub struct NativeResourceEngine {
    inner: Arc<ResourceEngine>,
}

/// `call` 的收尾：把 `Response` 变成 JSON 字符串。失败统一走 `URSI_RES_ERR:` 前缀让 JS 还原。
fn json_result(res: ursi_resource_core::error::Result<ursi_resource_core::protocol::Response>) -> Result<String> {
    let json = res.and_then(|r| r.into_json()).map_err(to_napi_err)?;
    serde_json::to_string(&json).map_err(|e| Error::new(Status::GenericFailure, e.to_string()))
}

fn download_result(res: ursi_resource_core::error::Result<ursi_resource_core::protocol::Response>) -> Result<JsDownload> {
    use ursi_resource_core::protocol::Response;
    match res.map_err(to_napi_err)? {
        Response::Download(d) => Ok(JsDownload { filename: d.filename, mime: d.mime, data: Buffer::from(d.data) }),
        _ => Err(Error::new(Status::GenericFailure, "unexpected response variant")),
    }
}

#[napi(object)]
pub struct JsRead {
    pub content: Buffer,
    pub mtime: f64,
    pub size: f64,
}

#[napi(object)]
pub struct JsDownload {
    pub filename: String,
    pub mime: String,
    pub data: Buffer,
}

#[napi(object)]
pub struct JsPingResult {
    pub rtt_ms: u32,
    pub version: String,
    pub os: String,
    pub arch: String,
    pub git: bool,
}

#[napi]
impl NativeResourceEngine {
    #[napi(constructor)]
    pub fn new(agent_dir: Option<String>) -> Self {
        Self {
            inner: Arc::new(ResourceEngine::new(agent_dir.map(PathBuf::from))),
        }
    }

    /// 通用入口：JS 传 `{ op: "...", ...args }`，这里按 `op` 构造 `Request`。
    /// 协议里的每个一次性请求都从这里走，新增能力只需在 `protocol.rs` 与此处各加一行。
    #[napi]
    pub async fn call(&self, target: JsTarget, op: String, args_json: String) -> Result<String> {
        let t = ResourceTarget::try_from(target)?;
        let req = build_request(&t, &op, &args_json)?;
        json_result(self.inner.dispatch(&t, req).await)
    }

    /// 本机同步版本：不走 tokio、不建 Promise。文件操作只有几十微秒，同步跑在 JS 主线程上
    /// 比异步调度的开销还小。远程位置不能用这个入口。
    #[napi]
    pub fn call_sync(&self, target: JsTarget, op: String, args_json: String) -> Result<String> {
        let t = ResourceTarget::try_from(target)?;
        if t.device.is_some() {
            return Err(js_err("call_sync 只支持本机位置"));
        }
        let req = build_request(&t, &op, &args_json)?;
        json_result(self.inner.dispatch_sync(&t, req))
    }

    /// 读文本文件。内容以 Buffer 直传：JSON 转义与 UTF-16 转换都比读文件本身贵，大文件尤其明显。
    #[napi]
    pub fn read_sync(&self, target: JsTarget, segments: Vec<String>) -> Result<JsRead> {
        let t = ResourceTarget::try_from(target)?;
        if t.device.is_some() {
            return Err(js_err("read_sync 只支持本机位置"));
        }
        let (content, mtime, size) = ursi_resource_core::local::read_bytes(&t.root, &segments).map_err(to_napi_err)?;
        Ok(JsRead {
            content: Buffer::from(content),
            mtime,
            size: size as f64,
        })
    }

    #[napi]
    pub async fn download(&self, target: JsTarget, segments: Vec<String>) -> Result<JsDownload> {
        let t = ResourceTarget::try_from(target)?;
        download_result(self.inner.dispatch(&t, Request::Download { root: t.root.clone(), segments }).await)
    }

    #[napi]
    pub async fn write(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        content: Buffer,
        options: Option<JsWriteOptions>,
    ) -> Result<String> {
        let t = ResourceTarget::try_from(target)?;
        let options = ursi_resource_core::types::WriteOptions {
            expect_mtime: options.as_ref().and_then(|o| o.expect_mtime),
            overwrite: options.as_ref().and_then(|o| o.overwrite).unwrap_or(false),
        };
        json_result(
            self.inner
                .dispatch(&t, Request::Write { root: t.root.clone(), segments, content: content.to_vec(), options })
                .await,
        )
    }

    async fn open_stream(
        &self,
        target: JsTarget,
        req: Request,
        on_event: ThreadsafeFunction<JsStreamEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsStreamHandle> {
        let t = ResourceTarget::try_from(target)?;
        let mut handle = self.inner.stream(&t, req).await.map_err(to_napi_err)?;
        let writer = handle.input.clone();
        let pump = tokio::spawn(async move {
            while let Some(ev) = handle.events.recv().await {
                let js = to_js_event(ev);
                let is_exit = js.kind == "exit";
                on_event.call(js, ThreadsafeFunctionCallMode::NonBlocking);
                if is_exit {
                    break;
                }
            }
            drop(handle);
        });
        Ok(JsStreamHandle {
            inner: JsStream { pump: Mutex::new(Some(pump)) },
            pty: writer,
        })
    }

    #[napi]
    pub async fn watch(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        recursive: bool,
        on_event: ThreadsafeFunction<JsStreamEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsStreamHandle> {
        let root = target.root.clone();
        self.open_stream(target, Request::WatchOpen { root, segments, recursive }, on_event).await
    }

    #[napi]
    pub async fn watch_dir_files(
        &self,
        target: JsTarget,
        segments: Vec<String>,
        suffix: String,
        on_delta: ThreadsafeFunction<JsStreamEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsStreamHandle> {
        let root = target.root.clone();
        self.open_stream(target, Request::WatchDirFiles { root, segments, suffix }, on_delta).await
    }

    #[napi]
    pub async fn open_pty(
        &self,
        target: JsTarget,
        options: JsPtyOptions,
        on_event: ThreadsafeFunction<JsStreamEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsStreamHandle> {
        let req = Request::PtyOpen {
            cwd: target.root.clone(),
            command: options.command,
            args: options.args.unwrap_or_default(),
            cols: options.cols.clamp(2, u16::MAX as u32) as u16,
            rows: options.rows.clamp(2, u16::MAX as u32) as u16,
            env: options.env.unwrap_or_default().into_iter().map(|e| (e.key, e.value)).collect(),
        };
        self.open_stream(target, req, on_event).await
    }

    #[napi]
    pub async fn spawn(
        &self,
        target: JsTarget,
        options: JsSpawnOptions,
        on_event: ThreadsafeFunction<JsStreamEvent, ErrorStrategy::Fatal>,
    ) -> Result<JsStreamHandle> {
        let req = Request::Spawn {
            cwd: target.root.clone(),
            command: options.command,
            args: options.args.unwrap_or_default(),
            env: options.env.unwrap_or_default().into_iter().map(|e| (e.key, e.value)).collect(),
            timeout_ms: options.timeout_ms.filter(|ms| *ms >= 0.0).map(|ms| ms as u64),
        };
        self.open_stream(target, req, on_event).await
    }

    #[napi]
    pub async fn ping(&self, device: String, ssh_args: Vec<String>) -> Result<JsPingResult> {
        let (rtt_ms, hs) = self.inner.ping(&device, &ssh_args).await.map_err(to_napi_err)?;
        Ok(JsPingResult {
            rtt_ms: rtt_ms.min(u32::MAX as u64) as u32,
            version: hs.version,
            os: hs.os,
            arch: hs.arch,
            git: hs.git,
        })
    }

    #[napi]
    pub async fn shutdown(&self) -> Result<()> {
        self.inner.shutdown().await;
        Ok(())
    }
}

/// `op` 是 `Request` 变体名的小写形式，`args_json` 是其余字段的 JSON 对象。
fn build_request(t: &ResourceTarget, op: &str, args_json: &str) -> Result<Request> {
    use serde_json::Value;
    let args: Value = if args_json.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(args_json).map_err(js_err)?
    };
    let root = t.root.clone();
    let segs = || -> Result<Vec<String>> { serde_json::from_value(args["segments"].clone()).map_err(js_err) };
    let field = |name: &str| -> Result<String> { serde_json::from_value(args[name].clone()).map_err(js_err) };
    Ok(match op {
        "realize" => Request::Realize { root },
        "browse" => Request::Browse { root },
        "createDir" => Request::CreateDir { root, name: field("name")? },
        "list" => Request::List { root, segments: segs()? },
        "read" => Request::Read { root, segments: segs()? },
        "stat" => Request::Stat { root, segments: segs()? },
        "mkdir" => Request::Mkdir { root, segments: segs()? },
        "rename" => Request::Rename { root, segments: segs()?, new_name: field("newName")? },
        "delete" => Request::Delete { root, segments: segs()? },
        "gitStatus" => Request::GitStatus { root },
        "gitBranches" => Request::GitBranches { root },
        "gitPush" => Request::GitPush { root },
        "gitPull" => Request::GitPull { root },
        "gitDiff" => Request::GitDiff { root, segments: segs()?, staged: args["staged"].as_bool().unwrap_or(false) },
        "gitStage" => Request::GitStage { root, segments: segs()? },
        "gitUnstage" => Request::GitUnstage { root, segments: segs()? },
        "gitCommit" => Request::GitCommit { root, message: field("message")? },
        "exec" => Request::Exec {
            cwd: root,
            command: field("command")?,
            args: serde_json::from_value(args["args"].clone()).unwrap_or_default(),
            timeout_ms: args["timeoutMs"].as_u64(),
        },
        "sqliteQuery" => {
            let params: Vec<SqlValue> = serde_json::from_value(args["params"].clone()).map_err(js_err)?;
            Request::SqliteQuery { root, segments: segs()?, sql: field("sql")?, params }
        }
        other => return Err(js_err(format!("unknown op: {other}"))),
    })
}
